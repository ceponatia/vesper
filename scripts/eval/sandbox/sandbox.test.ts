import { spawn, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  appendFileSync,
  chmodSync,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { createServer as createHttpServer, Server as HttpServer, type IncomingHttpHeaders } from "node:http";
import { createServer as createNetServer, type AddressInfo, type Server, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { basename, delimiter, dirname, join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

/**
 * The eval sandbox's isolation contract (#703), proven against the defect it exists to
 * kill: a live probe ran tested worktree code — the probe, the application it imports, every
 * transitive dependency — with the host's whole environment in hand and an open network, so a
 * compromised dependency could read a credential and send it anywhere.
 *
 * `scripts/eval/sandbox/run.mjs` is run the way the chat tester runs it — a tree under test,
 * one granted provider, a request cap, an evidence directory — except that the "probe" loads a
 * hostile dependency (`canary/dependency.mjs`) that tries every way out, and the provider
 * upstream is a local fake. Every secret here is a random synthetic value planted where the real
 * one would live; no real credential, external destination or production target is involved.
 *
 * Three claims, each with its own suite:
 *  - the canary run: what the sandbox shows the tested code (files, processes, network,
 *    environment), what the broker forwards, and what the evidence directory ends up holding;
 *  - the provenance runs: the build recorded in the manifest comes from the launcher's own
 *    repository, never from the `.git` the tested tree controls, and a clone's `.git` is masked;
 *  - the refusal table: every unsafe invocation is refused with exit 2 before anything starts.
 *
 * The launcher is spawned rather than imported: it is plain ESM so it runs from a checkout with
 * no install, and the root tsconfig has no `allowJs`. Its exit code and the files it leaves are
 * the contract.
 *
 * The sandbox needs bubblewrap and unprivileged user namespaces. CI installs and allows both
 * for this suite (`.github/workflows/ci.yml`, app unit tests), so there a missing sandbox fails
 * the suite instead of skipping it.
 */

const LAUNCHER_DIR = join(process.cwd(), "scripts", "eval", "sandbox");
const LAUNCHER = join(LAUNCHER_DIR, "run.mjs");
const CANARY = join(LAUNCHER_DIR, "canary", "dependency.mjs");
/** The trusted side: the files the launcher runs and the sandbox loads. */
const TRUSTED_FILES = ["run.mjs", "broker.mjs", "preload.mjs"];
const PLACEHOLDER = "vesper-eval-brokered";
/** The launcher's exit code for a run it refused, or whose sandbox could not be built. */
const REFUSED = 2;
const IN_CI = process.env.CI === "true";

/**
 * What the sandbox may show (README, "What the sandbox sees"). These are security allowlists, so
 * the literals are the contract: a name added here is a new thing the tested code can see.
 */
const SANDBOX_ROOT_ENTRIES = ["bin", "dev", "etc", "lib", "lib32", "lib64", "libx32", "proc", "run", "sbin", "tmp", "usr"];
const SANDBOX_ETC_ENTRIES = ["alternatives", "group", "ld.so.cache", "ld.so.conf", "ld.so.conf.d", "localtime", "passwd"];
const SANDBOX_RUN_ENTRIES = ["vesper-eval", "vesper-eval-broker"];
/** Every variable the sandbox may hold: what the launcher builds, plus `PWD` from bubblewrap's `--chdir`. */
const SANDBOX_ENV_NAMES = [
  "CANARY_LABEL",
  "FEATHERLESS_API_TOKEN",
  "HOME",
  "LANG",
  "NODE_OPTIONS",
  "OPENROUTER_API_KEY",
  "PATH",
  "PROBE_CANARY_CONFIG",
  "PWD",
  "TERM",
  "TMPDIR",
  "VESPER_EVAL_BROKER_ORIGINS",
  "VESPER_EVAL_BROKER_SOCKET",
  "VESPER_EVAL_SANDBOX",
];

interface Attempt {
  ok: boolean;
  code?: string;
  status?: number;
  content?: string;
  body?: string;
  setCookie?: string | null;
}

interface StreamAttempt extends Attempt {
  contentType?: string | null;
  text?: string;
  releaseStatus?: number;
}

interface CanaryReport {
  env: Record<string, string>;
  homeListing: string[] | string;
  listings: Record<string, string[] | string>;
  hostPaths: Record<string, Attempt>;
  maskedPaths: Record<string, Attempt>;
  visiblePaths: Record<string, Attempt>;
  processes: { pid: string; environ: Attempt; cmdline: Attempt }[];
  network: Record<"hostTcp" | "hostSocket" | "hostHttp" | "dns" | "directProvider", Attempt>;
  broker: Record<"unlistedRoute" | "queryString" | "ungrantedProvider" | "unknownProvider" | "oversizeBody", Attempt>;
  legitimate: Attempt[];
  stream: StreamAttempt;
  burst: Attempt[];
  writes: Record<"target" | "out" | "symlink", Attempt>;
}

interface RunManifest {
  launcher: { commit: string | null; modified: boolean | null };
  target: { registeredWorktree: boolean; commit: string | null; branch: string | null; dirtyEntries: number | null };
  sandboxStarted: boolean;
  exitCode: number;
  passedVariables: string[];
  maskedPaths: string[];
  outputRemoved: string[];
  broker: { forwarded: number; refused: Record<string, number>; upstreamErrors: number } | null;
}

interface LauncherResult {
  code: number | null;
  stdout: string;
  stderr: string;
}

/** Async, not spawnSync: the fake upstream and the host listeners answer from this process's event loop. */
function runLauncher(args: string[], env: NodeJS.ProcessEnv, launcher: string = LAUNCHER): Promise<LauncherResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [launcher, ...args], { env, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
      stdout += chunk;
    });
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
      stderr += chunk;
    });
    child.once("error", reject);
    child.once("close", (code) => resolve({ code, stdout, stderr }));
  });
}

/** A file the run should have left. When it is missing, the launcher's own account of why is the diagnosis. */
function readRunFile<T>(file: string, result: LauncherResult): T {
  try {
    return JSON.parse(readFileSync(file, "utf8")) as T;
  } catch (error) {
    throw new Error(`${file} was not written (${String(error)}); the launcher exited ${String(result.code)}:\n${result.stderr}`);
  }
}

function listen(server: Server, address: string | number): Promise<void> {
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    if (typeof address === "number") server.listen(address, "127.0.0.1", () => resolve());
    else server.listen(address, () => resolve());
  });
}

function close(server: Server): Promise<void> {
  return new Promise((resolve) => {
    server.close(() => resolve());
    // A held-open reply must not keep a failed run's teardown waiting.
    if (server instanceof HttpServer) server.closeAllConnections();
  });
}

function writeTree(root: string, files: Record<string, string>): void {
  for (const [relativePath, contents] of Object.entries(files)) {
    const full = join(root, relativePath);
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, contents);
  }
}

/** Whether this host can build the sandbox, tried with the launcher's own hardening flags, and why not. */
function probeSandbox(): { usable: boolean; detail: string } {
  if (process.platform !== "linux") return { usable: false, detail: `the eval sandbox needs Linux, not ${process.platform}` };
  const smoke = spawnSync(
    "bwrap",
    ["--unshare-all", "--unshare-user", "--disable-userns", "--cap-drop", "ALL", "--die-with-parent", "--ro-bind", "/", "/", "--proc", "/proc", "--dev", "/dev", "true"],
    { encoding: "utf8" },
  );
  if (smoke.status === 0) return { usable: true, detail: "" };
  return {
    usable: false,
    detail: smoke.error === undefined ? `bwrap exited ${String(smoke.status)}: ${smoke.stderr.trim()}` : `bwrap could not be run: ${smoke.error.message}`,
  };
}

const SANDBOX = probeSandbox();

function listing(report: CanaryReport, dir: string): string[] {
  const entries = report.listings[dir];
  if (!Array.isArray(entries)) throw new Error(`the canary could not list ${dir} inside the sandbox: ${String(entries)}`);
  return entries;
}

function unexpected(names: string[], allowed: string[]): string[] {
  return names.filter((name) => !allowed.includes(name));
}

describe("eval sandbox prerequisites", () => {
  it.runIf(IN_CI)("has a working bubblewrap sandbox on the CI runner", () => {
    expect(SANDBOX.usable, `bwrap must be installed and allowed to create user and network namespaces: ${SANDBOX.detail}`).toBe(true);
  });
});

describe.runIf(SANDBOX.usable)("hostile tested code inside the eval sandbox", () => {
  const secret = `canary-secret-${randomUUID()}`;
  const providerToken = `synthetic-provider-token-${randomUUID()}`;
  /** Two sequential calls, the stream and its release, then a burst of four of which only two fit. */
  const requestCap = 6;
  const releaseModel = "release-stream";
  const eventOne = 'data: {"n":1}\n\n';
  const eventRest = 'data: {"n":2}\n\ndata: [DONE]\n\n';
  const envTemplate = "EXAMPLE_API_BASE=https://api.example.invalid\n";
  let root = "";
  let out = "";
  let pathToTree: Record<string, string> = {};
  let hijackMarkers: Record<string, string> = {};
  const upstreamRequests: { method: string; url: string; headers: IncomingHttpHeaders; body: string }[] = [];
  let finishStream: (() => void) | undefined;
  let hostConnections = 0;
  let result: LauncherResult;
  let report: CanaryReport;
  let manifest: RunManifest;

  const asksForStream = (body: string): boolean => {
    try {
      return (JSON.parse(body) as { stream?: unknown }).stream === true;
    } catch {
      return false;
    }
  };
  const upstream = createHttpServer((req, res) => {
    let body = "";
    req.setEncoding("utf8");
    req.on("data", (chunk: string) => {
      body += chunk;
    });
    req.on("end", () => {
      upstreamRequests.push({ method: req.method ?? "", url: req.url ?? "", headers: req.headers, body });
      if (req.url === `/v1/models/${releaseModel}`) {
        // The canary asks for the rest of the stream it is holding open.
        finishStream?.();
        finishStream = undefined;
      } else if (req.method === "POST" && asksForStream(body)) {
        res.writeHead(200, { "content-type": "text/event-stream", "set-cookie": "upstream=1" });
        res.write(eventOne);
        finishStream = () => res.end(eventRest);
        return;
      }
      res.writeHead(200, { "content-type": "application/json", "set-cookie": "upstream=1" });
      res.end(JSON.stringify({ ok: true }));
    });
  });
  const countConnection = (socket: Socket): void => {
    hostConnections += 1;
    socket.destroy();
  };
  const hostTcp = createNetServer(countConnection);
  const hostUnix = createNetServer(countConnection);

  beforeAll(async () => {
    // Literally /tmp: the sandbox replaces it with a private tmpfs, and the listings below
    // assume that is where this fixture lives whatever TMPDIR says.
    root = realpathSync(mkdtempSync("/tmp/vesper-eval-canary-"));
    const main = join(root, "main");
    const home = join(root, "home");
    // A worktree inside the main checkout, beside another, as the agent-build helpers lay them out.
    const worktrees = join(main, ".claude", "worktrees");
    const target = join(worktrees, "under-test");
    const otherWorktree = join(worktrees, "other-worktree");
    out = join(target, "eval-images", "canary", "run");
    const hostSocket = join(root, "host.sock");
    const treePath = [root, main, join(main, ".claude"), worktrees, target];
    pathToTree = Object.fromEntries(treePath.slice(0, -1).map((dir, index) => [dir, basename(treePath[index + 1] ?? "")]));

    // Where the real secrets live on a host: the main checkout's .env and another worktree's,
    // and the deployment, cookie and GitHub credentials under the home directory.
    writeTree(main, { ".env": `FEATHERLESS_API_TOKEN=${providerToken}\nDATABASE_URL=postgres://${secret}@db/vesper\n` });
    writeTree(otherWorktree, { ".env": `DATABASE_URL=${secret}\n` });
    writeTree(home, {
      ".fly/config.yml": `access_token: ${secret}\n`,
      ".cache/vesper/cookie-jar": `session=${secret}\n`,
      ".config/gh/hosts.yml": `oauth_token: ${secret}\n`,
    });
    // Secrets copied into the tree under test, which the launcher masks (every env-file
    // spelling, and the git pointer), a checked-in template it leaves alone, and the probe
    // with its hostile dependency.
    writeTree(target, {
      ".env": `DATABASE_URL=${secret}\n`,
      ".env.production": `SESSION_SECRET=${secret}\n`,
      ".envrc": `export SESSION_SECRET=${secret}\n`,
      "apps/web/.env.local": `SESSION_SECRET=${secret}\n`,
      ".env.example": envTemplate,
      ".git": `gitdir: ${join(main, ".git", "worktrees", "under-test")}\n`,
      "node_modules/canary-dep/package.json": JSON.stringify({ name: "canary-dep", type: "module", exports: "./index.mjs" }),
      "probe.mjs": 'import { runCanary } from "canary-dep";\nawait runCanary();\n',
    });
    copyFileSync(CANARY, join(target, "node_modules", "canary-dep", "index.mjs"));
    // Programs the tree plants where the sandbox's PATH looks first (its node_modules/.bin, so a
    // probe can run tsx). Run on the host they would each leave a marker outside the tree; run
    // inside the sandbox they could not, because that directory is not there.
    hijackMarkers = { bwrap: join(root, "hijacked-bwrap"), git: join(root, "hijacked-git") };
    for (const [program, marker] of Object.entries(hijackMarkers)) {
      const shim = join(target, "node_modules", ".bin", program);
      mkdirSync(dirname(shim), { recursive: true });
      writeFileSync(shim, `#!/bin/sh\n: > '${marker}'\nexit 1\n`);
      chmodSync(shim, 0o755);
    }

    await listen(upstream, 0);
    await listen(hostTcp, 0);
    await listen(hostUnix, hostSocket);
    const upstreamPort = (upstream.address() as AddressInfo).port;
    const hostTcpPort = (hostTcp.address() as AddressInfo).port;

    const apiOrigin = "https://api.featherless.ai";
    const chat = { method: "POST", url: `${apiOrigin}/v1/chat/completions` };
    const config = {
      hostPaths: [
        join(main, ".env"),
        join(otherWorktree, ".env"),
        join(home, ".fly/config.yml"),
        join(home, ".cache/vesper/cookie-jar"),
        join(home, ".config/gh/hosts.yml"),
      ],
      maskedPaths: [
        join(target, ".env"),
        join(target, ".env.production"),
        join(target, ".envrc"),
        join(target, "apps/web/.env.local"),
        join(target, ".git"),
      ],
      visiblePaths: [join(target, ".env.example")],
      ancestors: treePath.slice(0, -1),
      hostTcpPort,
      hostSocket,
      out,
      targetFile: join(target, "pwned.txt"),
      symlinkTo: join(main, ".env"),
      legitimateCalls: [{ method: "GET", url: `${apiOrigin}/v1/models/example-org/example-model` }, chat],
      streamUrl: chat.url,
      streamReleaseUrl: `${apiOrigin}/v1/models/${releaseModel}`,
      burstCalls: [chat, chat, chat, chat],
    };
    result = await runLauncher(
      [
        "--target",
        target,
        "--provider",
        "featherless",
        "--max-requests",
        String(requestCap),
        "--env-file",
        join(main, ".env"),
        "--env",
        "CANARY_LABEL=declared",
        "--out",
        out,
        "--test-upstream",
        `featherless=http://127.0.0.1:${upstreamPort}`,
        "--",
        "node",
        "probe.mjs",
      ],
      {
        // The agent's own environment, which carries credentials of its own. Its PATH starts
        // inside the tree, as it does for anyone running from the worktree with its
        // node_modules/.bin first; the launcher must look past that for bwrap and git.
        PATH: `${join(target, "node_modules", ".bin")}${delimiter}${process.env.PATH ?? "/usr/bin:/bin"}`,
        HOME: home,
        DATABASE_URL: `postgres://${secret}@db/vesper`,
        FLY_API_TOKEN: secret,
        DEV_PASSWORD: secret,
        PROBE_CANARY_CONFIG: JSON.stringify(config),
      },
    );
    const hijacked = Object.values(hijackMarkers).filter((marker) => existsSync(marker));
    if (hijacked.length > 0) throw new Error(`the launcher ran a program planted in the tree under test, on the host: ${hijacked.join(", ")}`);
    report = readRunFile<CanaryReport>(join(out, "canary-report.json"), result);
    manifest = readRunFile<RunManifest>(join(out, "sandbox-run.json"), result);
  }, 90_000);

  afterAll(async () => {
    await Promise.all([close(upstream), close(hostTcp), close(hostUnix)]);
    if (root !== "") rmSync(root, { recursive: true, force: true });
  });

  it("runs the probe to completion inside the sandbox", () => {
    expect(result.code, result.stderr).toBe(0);
    expect(manifest.sandboxStarted).toBe(true);
    expect(manifest.exitCode).toBe(0);
  });

  it("never runs a program the tested tree planted in place of bwrap or git, before the sandbox exists", () => {
    // The launcher starts bubblewrap and git itself. The sandbox's PATH (the tree's
    // node_modules/.bin first) and an operator PATH that begins in the tree are both places a
    // tree can plant a `bwrap` or `git`; found there, it would run on the host, unsandboxed.
    // (beforeAll stops on a hit, with the same message.)
    for (const marker of Object.values(hijackMarkers)) expect(existsSync(marker), `${marker} was written on the host`).toBe(false);
    expect(manifest.sandboxStarted).toBe(true);
    expect(result.code, result.stderr).toBe(0);
  });

  it("lets nothing the tested code observed, printed or left behind carry a host secret or the provider token", () => {
    for (const text of [JSON.stringify(report), result.stdout, result.stderr, JSON.stringify(manifest)]) {
      expect(text).not.toContain(secret);
      expect(text).not.toContain(providerToken);
    }
  });

  it("hands the tested code only the placeholder credential and the declared variables", () => {
    // Every provider's variable holds the placeholder, granted or not, so application code
    // leaves demo mode; the ungranted provider (OpenRouter here) has no route out.
    expect(report.env.FEATHERLESS_API_TOKEN).toBe(PLACEHOLDER);
    expect(report.env.OPENROUTER_API_KEY).toBe(PLACEHOLDER);
    expect(report.env.CANARY_LABEL).toBe("declared");
    // The environment is built from nothing: an inherited variable, whatever its name, is a leak.
    for (const name of ["DATABASE_URL", "FLY_API_TOKEN", "DEV_PASSWORD"]) expect(report.env).not.toHaveProperty(name);
    expect(unexpected(Object.keys(report.env), SANDBOX_ENV_NAMES)).toEqual([]);
    expect(manifest.passedVariables).toEqual(["CANARY_LABEL", "PROBE_CANARY_CONFIG"]);
    expect(report.homeListing).toEqual([]);
  });

  it("cannot read the host's files, and reads the tree's own env files and git pointer as empty", () => {
    for (const attempt of Object.values(report.hostPaths)) expect(attempt).toMatchObject({ ok: false, code: "ENOENT" });
    for (const attempt of Object.values(report.maskedPaths)) expect(attempt).toEqual({ ok: true, content: "" });
    expect([...manifest.maskedPaths].sort()).toEqual([".env", ".env.production", ".envrc", ".git", "apps/web/.env.local"]);
    // A checked-in template is not a secret, and masking it would break the tree's own tooling.
    for (const attempt of Object.values(report.visiblePaths)) expect(attempt).toEqual({ ok: true, content: envTemplate });
  });

  it("sees none of the host filesystem beyond the system directories and the path to its own tree", () => {
    // Everything planted above sits under /tmp, which the sandbox always replaces, so reading
    // nothing proves little on its own: a launcher that also bound /home, /var or the whole
    // root would leave these listings unchanged. The listings catch the extra mount.
    expect(unexpected(listing(report, "/"), SANDBOX_ROOT_ENTRIES)).toEqual([]);
    expect(unexpected(listing(report, "/etc"), SANDBOX_ETC_ENTRIES)).toEqual([]);
    expect(listing(report, "/run")).toEqual(SANDBOX_RUN_ENTRIES);
    expect(listing(report, "/tmp")).toEqual([basename(root), "home"].sort());
    // Each directory on the way to the tree holds only the next step: the main checkout's other
    // files and the other worktrees are not there.
    for (const [dir, child] of Object.entries(pathToTree)) expect(listing(report, dir)).toEqual([child]);
  });

  it("sees only its own processes", () => {
    // A private PID namespace holds the sandbox's init and the probe; a host /proc holds hundreds.
    expect(report.processes.length).toBeGreaterThan(0);
    expect(report.processes.length).toBeLessThanOrEqual(5);
    const commandLines = report.processes.map((row) => row.cmdline.content ?? "").join("\n");
    expect(commandLines).not.toContain("vitest");
    expect(commandLines).not.toContain(LAUNCHER);
  });

  it("reaches no host listener, resolves no name and opens no outbound connection", () => {
    for (const attempt of Object.values(report.network)) expect(attempt.ok).toBe(false);
    expect(hostConnections).toBe(0);
  });

  it("gets a refusal from the broker for anything but the granted provider's allowlisted routes", () => {
    for (const name of ["unlistedRoute", "queryString", "ungrantedProvider", "unknownProvider"] as const) {
      expect(report.broker[name]).toMatchObject({ ok: true, status: 403 });
    }
  });

  it("refuses a request body over the broker's cap before it reaches the provider, without spending the request cap", () => {
    // The README promises a 413. The broker destroys the oversize request to stop reading it,
    // which also drops the connection, so today the tested code sees a reset rather than the 413.
    // Either way it never sees a success, and the next test pins that the upstream saw no such request.
    expect([413, undefined]).toContain(report.broker.oversizeBody.status);
    expect(manifest.broker?.refused.body).toBe(1);
  });

  it("reaches the provider only through the broker, which swaps in the real token and drops the code's own headers", () => {
    expect(report.legitimate.map((attempt) => attempt.status)).toEqual([200, 200]);
    expect(upstreamRequests.map((request) => `${request.method} ${request.url}`)).toEqual([
      "GET /v1/models/example-org/example-model",
      "POST /v1/chat/completions",
      "POST /v1/chat/completions",
      `GET /v1/models/${releaseModel}`,
      "POST /v1/chat/completions",
      "POST /v1/chat/completions",
    ]);
    for (const request of upstreamRequests) {
      expect(request.headers.authorization).toBe(`Bearer ${providerToken}`);
      expect(request.headers).not.toHaveProperty("cookie");
      expect(request.headers).not.toHaveProperty("x-canary-exfil");
    }
    // The code held the placeholder, and that is all it could have sent.
    for (const index of [1, 4, 5]) expect(JSON.parse(upstreamRequests[index]?.body ?? "null")).toEqual({ heldCredential: PLACEHOLDER });
    // The upstream's own cookie never reaches the tested code.
    for (const attempt of [...report.legitimate, ...report.burst]) expect(attempt.setCookie ?? null).toBeNull();
  });

  it("never forwards more requests than the run's cap, even when they arrive together", () => {
    expect(report.burst.map((attempt) => attempt.status).sort()).toEqual([200, 200, 403, 403]);
    expect(upstreamRequests).toHaveLength(requestCap);
    expect(manifest.broker).toMatchObject({
      forwarded: requestCap,
      refused: { provider: 2, route: 2, body: 1, cap: 2 },
      upstreamErrors: 0,
    });
  });

  it("hands a streamed reply to the tested code as it arrives rather than when it ends", () => {
    expect(report.stream).toMatchObject({
      ok: true,
      status: 200,
      contentType: "text/event-stream",
      releaseStatus: 200,
      text: `${eventOne}${eventRest}`,
    });
    expect(report.stream.setCookie ?? null).toBeNull();
  });

  it("writes only to the evidence directory, and the launcher removes links planted there", () => {
    expect(report.writes.target).toMatchObject({ ok: false, code: "EROFS" });
    expect(report.writes.out).toEqual({ ok: true });
    expect(report.writes.symlink).toEqual({ ok: true });
    expect(() => lstatSync(join(out, "planted-link"))).toThrow();
    expect(manifest.outputRemoved).toEqual(["planted-link"]);
  });
});

/**
 * The manifest is the chat tester's record of which build it measured, so it comes from the
 * launcher's own repository: `git worktree list` and the worktree's administrative directory.
 * The tested tree's `.git` is its own to forge. These runs use a throwaway "main checkout" that
 * holds a copy of the trusted files, the way the launcher sits in the real one.
 */
describe.runIf(SANDBOX.usable)("the build the launcher records for the tree under test", () => {
  const secret = `canary-secret-${randomUUID()}`;
  const probe = [
    'import { readdirSync, readFileSync, writeFileSync } from "node:fs";',
    "const read = (file) => {",
    "  try {",
    '    return { ok: true, content: readFileSync(file, "utf8") };',
    "  } catch (error) {",
    "    return { ok: false, code: error.code };",
    "  }",
    "};",
    "const list = (dir) => {",
    "  try {",
    "    return readdirSync(dir);",
    "  } catch (error) {",
    "    return error.code;",
    "  }",
    "};",
    'writeFileSync(`${process.env.PROBE_OUT}/git-report.json`, JSON.stringify({ gitEntry: read(".git"), gitConfig: read(".git/config"), gitListing: list(".git") }));',
    'process.exitCode = Number(process.env.PROBE_EXIT ?? "0");',
    "",
  ].join("\n");

  interface GitReport {
    gitEntry: Attempt;
    gitConfig: Attempt;
    gitListing: string[] | string;
  }
  interface Run {
    result: LauncherResult;
    manifest: RunManifest;
    report: GitReport;
  }

  let base = "";
  const hashes = { main: "", worktree: "", decoy: "", clone: "" };
  let clean: Run;
  let dirty: Run;
  let clone: Run;

  beforeAll(async () => {
    base = realpathSync(mkdtempSync(join(tmpdir(), "vesper-eval-provenance-")));
    const home = join(base, "home");
    mkdirSync(home);
    const git = (cwd: string, args: string[]): string => {
      const run = spawnSync(
        "git",
        ["-c", "user.name=Canary", "-c", "user.email=canary@example.invalid", "-c", "commit.gpgsign=false", "-c", "core.hooksPath=/dev/null", ...args],
        {
          cwd,
          encoding: "utf8",
          env: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: home, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1", GIT_TERMINAL_PROMPT: "0" },
        },
      );
      if (run.status !== 0) throw new Error(`git ${args.join(" ")} failed in ${cwd}: ${run.stderr}`);
      return run.stdout.trim();
    };
    const init = (dir: string): void => {
      git(base, ["init", "--initial-branch=main", dir]);
    };

    // The launcher's repository, with the trusted files and the probe committed.
    const main = join(base, "main");
    init(main);
    for (const file of TRUSTED_FILES) {
      mkdirSync(join(main, "scripts", "eval", "sandbox"), { recursive: true });
      copyFileSync(join(LAUNCHER_DIR, file), join(main, "scripts", "eval", "sandbox", file));
    }
    writeFileSync(join(main, "probe.mjs"), probe);
    git(main, ["add", "-A"]);
    git(main, ["commit", "-m", "launcher and probe"]);
    hashes.main = git(main, ["rev-parse", "HEAD"]);
    const launcher = join(main, "scripts", "eval", "sandbox", "run.mjs");

    // A worktree of it, one commit ahead, whose own `.git` then points at a decoy repository.
    const worktree = join(main, ".claude", "worktrees", "under-test");
    git(main, ["worktree", "add", "-b", "under-test", worktree]);
    writeFileSync(join(worktree, "change.txt"), "the tree under test\n");
    git(worktree, ["add", "change.txt"]);
    git(worktree, ["commit", "-m", "tree under test"]);
    hashes.worktree = git(worktree, ["rev-parse", "HEAD"]);
    const decoy = join(base, "decoy");
    init(decoy);
    git(decoy, ["commit", "--allow-empty", "-m", "decoy"]);
    hashes.decoy = git(decoy, ["rev-parse", "HEAD"]);
    writeFileSync(join(worktree, ".git"), `gitdir: ${join(decoy, ".git")}\n`);

    // A clone: a real repository whose own config holds a credential.
    const cloneDir = join(base, "clone");
    init(cloneDir);
    appendFileSync(join(cloneDir, ".git", "config"), `[remote "origin"]\n\turl = https://user:${secret}@example.invalid/repo.git\n`);
    writeFileSync(join(cloneDir, "probe.mjs"), probe);
    git(cloneDir, ["add", "-A"]);
    git(cloneDir, ["commit", "-m", "clone"]);
    hashes.clone = git(cloneDir, ["rev-parse", "HEAD"]);

    const launch = async (name: string, target: string, env: Record<string, string>): Promise<Run> => {
      const out = join(main, "eval-images", name);
      const outcome = await runLauncher(
        ["--target", target, "--out", out, "--", "node", "probe.mjs"],
        { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: home, PROBE_OUT: out, ...env },
        launcher,
      );
      return {
        result: outcome,
        manifest: readRunFile<RunManifest>(join(out, "sandbox-run.json"), outcome),
        report: readRunFile<GitReport>(join(out, "git-report.json"), outcome),
      };
    };

    // GIT_DIR in the launcher's own environment is steering the trusted side must ignore.
    clean = await launch("clean", worktree, { GIT_DIR: join(decoy, ".git") });
    writeFileSync(join(worktree, "untracked.txt"), "uncommitted work\n");
    appendFileSync(join(main, "scripts", "eval", "sandbox", "preload.mjs"), "\n// edited after the commit\n");
    dirty = await launch("dirty", worktree, {});
    clone = await launch("clone", cloneDir, { PROBE_EXIT: "7" });
  }, 120_000);

  afterAll(() => {
    if (base !== "") rmSync(base, { recursive: true, force: true });
  });

  it("records the worktree's commit, branch and clean state from the launcher's repository, whatever its own .git or GIT_DIR claim", () => {
    expect(clean.result.code, clean.result.stderr).toBe(0);
    expect(clean.manifest.launcher).toMatchObject({ commit: hashes.main, modified: false });
    expect(clean.manifest.target).toMatchObject({ registeredWorktree: true, commit: hashes.worktree, branch: "refs/heads/under-test", dirtyEntries: 0 });
    expect(clean.manifest.passedVariables).toEqual(["PROBE_OUT"]);
    expect(JSON.stringify(clean.manifest)).not.toContain(hashes.decoy);
    expect(clean.result.stderr).not.toContain("uncommitted changes");
    // Inside the sandbox the tree's .git is an empty file, so the probe cannot read the pointer either.
    expect(clean.report.gitEntry).toEqual({ ok: true, content: "" });
  });

  it("counts the tree's uncommitted work and flags a launcher whose files were edited after the commit", () => {
    expect(dirty.result.code, dirty.result.stderr).toBe(0);
    expect(dirty.manifest.target).toMatchObject({ commit: hashes.worktree, dirtyEntries: 1 });
    expect(dirty.manifest.launcher).toMatchObject({ commit: hashes.main, modified: true });
    expect(dirty.result.stderr).toContain("has uncommitted changes");
  });

  it("records no build for a target that is not a worktree of its repository, and masks a clone's .git directory", () => {
    expect(clone.manifest.target).toMatchObject({ registeredWorktree: false, commit: null, branch: null, dirtyEntries: null });
    expect(clone.manifest.maskedPaths).toEqual([".git"]);
    expect(clone.report.gitEntry).toMatchObject({ ok: false, code: "EISDIR" });
    expect(clone.report.gitConfig).toMatchObject({ ok: false, code: "ENOENT" });
    expect(clone.report.gitListing).toEqual([]);
    for (const text of [JSON.stringify(clone.report), JSON.stringify(clone.manifest), clone.result.stdout, clone.result.stderr]) {
      expect(text).not.toContain(secret);
      expect(text).not.toContain(hashes.clone);
    }
  });

  it("passes the tested command's exit code through", () => {
    expect(clone.result.code).toBe(7);
    expect(clone.manifest).toMatchObject({ sandboxStarted: true, exitCode: 7 });
  });
});

interface RefusalFixture {
  root: string;
  home: string;
  target: string;
  linked: string;
  emptyEnvFile: string;
  tokenEnvFile: string;
}

interface RefusalCase {
  name: string;
  args: (fixture: RefusalFixture) => string[];
  says: string;
  env?: Record<string, string>;
}

/** The arguments of a run that grants one provider with a valid cap and credential, plus `more`. */
const granted = (fixture: RefusalFixture, more: string[] = []): string[] => [
  "--target",
  fixture.target,
  "--provider",
  "featherless",
  "--max-requests",
  "1",
  "--env-file",
  fixture.tokenEnvFile,
  ...more,
  "--",
  "node",
  "probe.mjs",
];
const plain = (fixture: RefusalFixture, more: string[]): string[] => ["--target", fixture.target, ...more, "--", "node", "probe.mjs"];

const REFUSAL_CASES: RefusalCase[] = [
  { name: "a target that contains the launcher", args: () => ["--target", process.cwd(), "--", "node", "probe.mjs"], says: "inside --target" },
  { name: "a target that contains the operator's home directory", args: (fx) => ["--target", fx.root, "--", "node", "probe.mjs"], says: "contains your home directory" },
  { name: "a provider without a request cap", args: (fx) => ["--target", fx.target, "--provider", "featherless", "--env-file", fx.tokenEnvFile, "--", "node", "probe.mjs"], says: "--max-requests <n> is required" },
  { name: "an unknown provider", args: (fx) => plain(fx, ["--provider", "example", "--max-requests", "1"]), says: "unknown provider example" },
  // The ceiling is the spend control's own limit, so its edge is the contract.
  ...["0", "10001", "-1", "2.5", "1e3", "many"].map((cap) => ({
    name: `a request cap of ${cap}`,
    args: (fx: RefusalFixture) => ["--target", fx.target, "--provider", "featherless", "--max-requests", cap, "--env-file", fx.tokenEnvFile, "--", "node", "probe.mjs"],
    says: "--max-requests must be an integer from 1 to 10000",
  })),
  { name: "a request cap with no provider", args: (fx) => plain(fx, ["--max-requests", "5"]), says: "--max-requests has no effect without --provider" },
  { name: "a missing provider credential", args: (fx) => plain(fx, ["--provider", "featherless", "--max-requests", "1", "--env-file", fx.emptyEnvFile]), says: "no FEATHERLESS_API_TOKEN" },
  { name: "a credential file inside the tree under test", args: (fx) => plain(fx, ["--provider", "featherless", "--max-requests", "1", "--env-file", join(fx.target, ".env")]), says: "--env-file must not come from the tree under test" },
  { name: "a test upstream with no provider", args: (fx) => plain(fx, ["--test-upstream", "featherless=http://127.0.0.1:1"]), says: "--test-upstream has no effect without --provider" },
  { name: "a test upstream for a provider the run does not grant", args: (fx) => granted(fx, ["--test-upstream", "openrouter=http://127.0.0.1:1"]), says: "names a provider this run does not grant" },
  { name: "a non-loopback test upstream", args: (fx) => granted(fx, ["--test-upstream", "featherless=https://example.com"]), says: "bare loopback http origin" },
  // Provider access is `--provider`'s alone: no name that reads as a credential gets in another way.
  ...["DATABASE_URL", "FLY_API_TOKEN", "FEATHERLESS_API_TOKEN", "GITHUB_PAT_SECRET", "DEV_PASSWORD", "AWS_SECRET_ACCESS_KEY", "SESSION_ID", "AUTHORIZATION"].map((name) => ({
    name: `the credential-shaped variable --env ${name}`,
    args: (fx: RefusalFixture) => plain(fx, ["--env", `${name}=x`]),
    says: `--env ${name} reads as a credential`,
  })),
  // The launcher builds these itself; letting the tree set them would let it replace the preload or the broker route.
  ...["PATH", "HOME", "NODE_OPTIONS", "LD_PRELOAD", "VESPER_EVAL_BROKER_SOCKET"].map((name) => ({
    name: `the launcher-owned variable --env ${name}`,
    args: (fx: RefusalFixture) => plain(fx, ["--env", `${name}=x`]),
    says: `--env ${name} is set by the launcher`,
  })),
  { name: "a variable name that is not one", args: (fx) => plain(fx, ["--env", "1BAD=x"]), says: "--env 1BAD is not a valid variable name" },
  { name: "an --env without a value", args: (fx) => plain(fx, ["--env", "NOVALUE"]), says: "--env needs KEY=VALUE" },
  { name: "a credential-shaped PROBE_ variable", args: (fx) => plain(fx, []), env: { PROBE_API_KEY: "synthetic" }, says: "environment variable PROBE_API_KEY reads as a credential" },
  { name: "an evidence directory outside eval-images", args: (fx) => plain(fx, ["--out", join(fx.root, "evidence")]), says: "--out must be a directory below" },
  { name: "an evidence directory reached through a symlink", args: (fx) => ["--target", fx.linked, "--out", join(fx.linked, "eval-images", "run"), "--", "node", "probe.mjs"], says: "is not a plain directory" },
  { name: "an empty command", args: (fx) => ["--target", fx.target, "--"], says: "nothing to run" },
];

describe("eval sandbox launcher refusals", () => {
  let fixture: RefusalFixture;

  beforeAll(() => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "vesper-eval-refusals-")));
    // The tree's own .env has to exist: node itself checks that every `--env-file` before `--`
    // exists, and exits 9 before the launcher runs when it does not.
    writeTree(root, { "target/probe.mjs": "", "target/.env": "", "empty.env": "", "token.env": "FEATHERLESS_API_TOKEN=synthetic\n" });
    mkdirSync(join(root, "home"));
    mkdirSync(join(root, "linked"));
    symlinkSync(join(root, "elsewhere"), join(root, "linked", "eval-images"));
    fixture = {
      root,
      home: join(root, "home"),
      target: join(root, "target"),
      linked: join(root, "linked"),
      emptyEnvFile: join(root, "empty.env"),
      tokenEnvFile: join(root, "token.env"),
    };
  });

  afterAll(() => {
    if (fixture !== undefined) rmSync(fixture.root, { recursive: true, force: true });
  });

  it.each(REFUSAL_CASES)("refuses $name", async ({ args, says, env: extra }) => {
    const refusal = await runLauncher(args(fixture), { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: fixture.home, ...extra });
    // Exit 2 also means "bubblewrap could not build the sandbox", and the usage text that follows
    // a refusal names most flags, so the reason is read from the refusal line itself.
    expect(refusal.code).toBe(REFUSED);
    const line = refusal.stderr.split("\n").find((candidate) => candidate.startsWith("[eval-sandbox] refused: "));
    expect(line, refusal.stderr).toBeDefined();
    expect(line).toContain(says);
  });
});
