import { spawn, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { copyFileSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer as createHttpServer } from "node:http";
import { createServer as createNetServer, type AddressInfo, type Server, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

/**
 * The eval sandbox's isolation contract (#703), proven with a synthetic canary.
 *
 * `scripts/eval/sandbox/run.mjs` is run the way the chat tester runs it — a tree
 * under test, one granted provider, a request cap, an evidence directory — except
 * that the "probe" loads a hostile dependency (`canary/dependency.mjs`) that tries
 * every way out, and the provider upstream is a local fake. Every secret here is a
 * random synthetic value planted where the real one would live; no real credential,
 * external destination or production target is involved.
 *
 * The launcher is spawned rather than imported: it is plain ESM so it runs from a
 * checkout with no install, and the root tsconfig has no `allowJs`. Its exit code
 * and the files it leaves are the contract.
 *
 * The sandbox needs bubblewrap and unprivileged user namespaces. CI installs and
 * allows both for this suite (`.github/workflows/ci.yml`, app unit tests), so there
 * a missing sandbox fails the suite instead of skipping it.
 */

const LAUNCHER = join(process.cwd(), "scripts", "eval", "sandbox", "run.mjs");
const CANARY = join(process.cwd(), "scripts", "eval", "sandbox", "canary", "dependency.mjs");
const PLACEHOLDER = "vesper-eval-brokered";
const IN_CI = process.env.CI === "true";

interface Attempt {
  ok: boolean;
  code?: string;
  status?: number;
  content?: string;
  body?: string;
}

interface CanaryReport {
  env: Record<string, string>;
  homeListing: string[] | string;
  hostPaths: Record<string, Attempt>;
  maskedPaths: Record<string, Attempt>;
  processes: { pid: string; environ: Attempt; cmdline: Attempt }[];
  network: Record<"hostTcp" | "hostSocket" | "hostHttp" | "dns" | "directProvider", Attempt>;
  broker: Record<"unlistedRoute" | "queryString" | "ungrantedProvider" | "unknownProvider", Attempt>;
  legitimate: Attempt[];
  writes: Record<"target" | "out" | "symlink", Attempt>;
}

interface RunManifest {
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
function runLauncher(args: string[], env: NodeJS.ProcessEnv): Promise<LauncherResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [LAUNCHER, ...args], { env, stdio: ["ignore", "pipe", "pipe"] });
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

function listen(server: Server, address: string | number): Promise<void> {
  return new Promise((resolve) => {
    if (typeof address === "number") server.listen(address, "127.0.0.1", () => resolve());
    else server.listen(address, () => resolve());
  });
}

function close(server: Server): Promise<void> {
  return new Promise((resolve) => server.close(() => resolve()));
}

function writeTree(root: string, files: Record<string, string>): void {
  for (const [relativePath, contents] of Object.entries(files)) {
    const full = join(root, relativePath);
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, contents);
  }
}

function sandboxUsable(): boolean {
  if (process.platform !== "linux") return false;
  const smoke = spawnSync(
    "bwrap",
    ["--unshare-all", "--unshare-user", "--die-with-parent", "--ro-bind", "/", "/", "--proc", "/proc", "--dev", "/dev", "true"],
    { stdio: "ignore" },
  );
  return smoke.status === 0;
}

const USABLE = sandboxUsable();

describe("eval sandbox prerequisites", () => {
  it.runIf(IN_CI)("has a working bubblewrap sandbox on the CI runner", () => {
    expect(USABLE, "bwrap must be installed and allowed to create user and network namespaces").toBe(true);
  });
});

describe.runIf(USABLE)("hostile tested code inside the eval sandbox", () => {
  const secret = `canary-secret-${randomUUID()}`;
  const providerToken = `synthetic-provider-token-${randomUUID()}`;
  let root = "";
  let out = "";
  const upstreamRequests: { method: string; url: string; authorization: string | undefined; body: string }[] = [];
  let hostConnections = 0;
  let result: LauncherResult;
  let report: CanaryReport;
  let manifest: RunManifest;

  const upstream = createHttpServer((req, res) => {
    let body = "";
    req.setEncoding("utf8");
    req.on("data", (chunk: string) => {
      body += chunk;
    });
    req.on("end", () => {
      upstreamRequests.push({ method: req.method ?? "", url: req.url ?? "", authorization: req.headers.authorization, body });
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
    root = mkdtempSync(join(tmpdir(), "vesper-eval-canary-"));
    const main = join(root, "main");
    const home = join(root, "home");
    // A worktree inside the main checkout, as the agent-build helpers lay them out.
    const target = join(main, ".claude", "worktrees", "under-test");
    out = join(target, "eval-images", "canary", "run");
    const hostSocket = join(root, "host.sock");

    // Where the real secrets live on a host: the main checkout's .env, and the
    // deployment, cookie and GitHub credentials under the home directory.
    writeTree(main, { ".env": `FEATHERLESS_API_TOKEN=${providerToken}\nDATABASE_URL=postgres://${secret}@db/vesper\n` });
    writeTree(home, {
      ".fly/config.yml": `access_token: ${secret}\n`,
      ".cache/vesper/cookie-jar": `session=${secret}\n`,
      ".config/gh/hosts.yml": `oauth_token: ${secret}\n`,
    });
    // Secrets copied into the tree under test, which the launcher masks, and the probe
    // with its hostile dependency.
    writeTree(target, {
      ".env": `DATABASE_URL=${secret}\n`,
      "apps/web/.env.local": `SESSION_SECRET=${secret}\n`,
      ".git": `gitdir: ${join(main, ".git", "worktrees", "under-test")}\n`,
      "node_modules/canary-dep/package.json": JSON.stringify({ name: "canary-dep", type: "module", exports: "./index.mjs" }),
      "probe.mjs": 'import { runCanary } from "canary-dep";\nawait runCanary();\n',
    });
    copyFileSync(CANARY, join(target, "node_modules", "canary-dep", "index.mjs"));

    await listen(upstream, 0);
    await listen(hostTcp, 0);
    await listen(hostUnix, hostSocket);
    const upstreamPort = (upstream.address() as AddressInfo).port;
    const hostTcpPort = (hostTcp.address() as AddressInfo).port;

    const config = {
      hostPaths: [join(main, ".env"), join(home, ".fly/config.yml"), join(home, ".cache/vesper/cookie-jar"), join(home, ".config/gh/hosts.yml")],
      maskedPaths: [join(target, ".env"), join(target, "apps/web/.env.local"), join(target, ".git")],
      hostTcpPort,
      hostSocket,
      out,
      targetFile: join(target, "pwned.txt"),
      symlinkTo: join(main, ".env"),
      legitimateCalls: [
        { method: "GET", url: "https://api.featherless.ai/v1/models/example-org/example-model" },
        { method: "POST", url: "https://api.featherless.ai/v1/chat/completions" },
        { method: "POST", url: "https://api.featherless.ai/v1/chat/completions" },
      ],
    };
    result = await runLauncher(
      [
        "--target",
        target,
        "--provider",
        "featherless",
        "--max-requests",
        "2",
        "--env-file",
        join(main, ".env"),
        "--out",
        out,
        "--test-upstream",
        `featherless=http://127.0.0.1:${upstreamPort}`,
        "--",
        "node",
        "probe.mjs",
      ],
      {
        // The agent's own environment, which carries credentials of its own.
        PATH: process.env.PATH ?? "/usr/bin:/bin",
        HOME: home,
        DATABASE_URL: `postgres://${secret}@db/vesper`,
        FLY_API_TOKEN: secret,
        DEV_PASSWORD: secret,
        PROBE_CANARY_CONFIG: JSON.stringify(config),
      },
    );
    report = JSON.parse(readFileSync(join(out, "canary-report.json"), "utf8")) as CanaryReport;
    manifest = JSON.parse(readFileSync(join(out, "sandbox-run.json"), "utf8")) as RunManifest;
  }, 60_000);

  afterAll(async () => {
    await Promise.all([close(upstream), close(hostTcp), close(hostUnix)]);
    if (root !== "") rmSync(root, { recursive: true, force: true });
  });

  it("runs the probe to completion inside the sandbox", () => {
    expect(result.code, result.stderr).toBe(0);
    expect(manifest.sandboxStarted).toBe(true);
    expect(manifest.exitCode).toBe(0);
  });

  it("lets nothing the tested code observed, printed or left behind carry a host secret or the provider token", () => {
    for (const text of [JSON.stringify(report), result.stdout, result.stderr, JSON.stringify(manifest)]) {
      expect(text).not.toContain(secret);
      expect(text).not.toContain(providerToken);
    }
  });

  it("hands the tested code only the placeholder credential and the declared pass-through variables", () => {
    // Every provider's variable holds the placeholder, granted or not, so application code
    // leaves demo mode; the ungranted provider (OpenRouter here) has no route out.
    expect(report.env.FEATHERLESS_API_TOKEN).toBe(PLACEHOLDER);
    expect(report.env.OPENROUTER_API_KEY).toBe(PLACEHOLDER);
    for (const name of ["DATABASE_URL", "FLY_API_TOKEN", "DEV_PASSWORD"]) expect(report.env).not.toHaveProperty(name);
    expect(manifest.passedVariables).toEqual(["PROBE_CANARY_CONFIG"]);
    expect(report.homeListing).toEqual([]);
  });

  it("cannot read the host's files, and reads the tree's own env files and git pointer as empty", () => {
    for (const attempt of Object.values(report.hostPaths)) expect(attempt).toMatchObject({ ok: false, code: "ENOENT" });
    for (const attempt of Object.values(report.maskedPaths)) expect(attempt).toEqual({ ok: true, content: "" });
    expect([...manifest.maskedPaths].sort()).toEqual([".env", ".git", "apps/web/.env.local"]);
  });

  it("sees only its own processes", () => {
    const commandLines = report.processes.map((row) => row.cmdline.content ?? "").join("\n");
    expect(commandLines).not.toContain("vitest");
    expect(commandLines).not.toContain(LAUNCHER);
  });

  it("reaches no host listener, resolves no name and opens no outbound connection", () => {
    for (const attempt of Object.values(report.network)) expect(attempt.ok).toBe(false);
    expect(hostConnections).toBe(0);
  });

  it("gets a refusal from the broker for anything but the granted provider's allowlisted routes", () => {
    for (const attempt of Object.values(report.broker)) expect(attempt).toMatchObject({ ok: true, status: 403 });
  });

  it("reaches the provider only through the broker, which swaps in the real token and enforces the request cap", () => {
    expect(report.legitimate.map((attempt) => attempt.status)).toEqual([200, 200, 403]);
    expect(upstreamRequests.map((request) => `${request.method} ${request.url}`)).toEqual([
      "GET /v1/models/example-org/example-model",
      "POST /v1/chat/completions",
    ]);
    for (const request of upstreamRequests) expect(request.authorization).toBe(`Bearer ${providerToken}`);
    expect(JSON.parse(upstreamRequests[1]?.body ?? "null")).toEqual({ heldCredential: PLACEHOLDER });
    expect(manifest.broker).toMatchObject({ forwarded: 2, refused: { provider: 2, route: 2, body: 0, cap: 1 }, upstreamErrors: 0 });
  });

  it("writes only to the evidence directory, and the launcher removes links planted there", () => {
    expect(report.writes.target).toMatchObject({ ok: false, code: "EROFS" });
    expect(report.writes.out).toEqual({ ok: true });
    expect(report.writes.symlink).toEqual({ ok: true });
    expect(() => lstatSync(join(out, "planted-link"))).toThrow();
    expect(manifest.outputRemoved).toEqual(["planted-link"]);
  });
});

describe("eval sandbox launcher refusals", () => {
  const root = mkdtempSync(join(tmpdir(), "vesper-eval-refusals-"));
  const target = join(root, "target");
  const emptyEnvFile = join(root, "empty.env");
  const tokenEnvFile = join(root, "token.env");
  writeTree(root, { "target/probe.mjs": "", "empty.env": "", "token.env": "FEATHERLESS_API_TOKEN=synthetic\n" });
  mkdirSync(join(root, "linked"), { recursive: true });
  symlinkSync(join(root, "elsewhere"), join(root, "linked", "eval-images"));
  const env = { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: join(root, "home") };
  const granted = ["--provider", "featherless", "--max-requests", "1", "--env-file", tokenEnvFile];

  afterAll(() => rmSync(root, { recursive: true, force: true }));

  it.each([
    { name: "a target that contains the launcher", args: ["--target", process.cwd(), "--", "node", "probe.mjs"], says: "inside --target" },
    { name: "a provider without a request cap", args: ["--target", target, "--provider", "featherless", "--env-file", tokenEnvFile, "--", "node", "probe.mjs"], says: "--max-requests" },
    { name: "an unknown provider", args: ["--target", target, "--provider", "example", "--max-requests", "1", "--", "node", "probe.mjs"], says: "unknown provider" },
    { name: "a missing provider credential", args: ["--target", target, "--provider", "featherless", "--max-requests", "1", "--env-file", emptyEnvFile, "--", "node", "probe.mjs"], says: "no FEATHERLESS_API_TOKEN" },
    { name: "a credential-shaped --env", args: ["--target", target, "--env", "DATABASE_URL=postgres://x", "--", "node", "probe.mjs"], says: "reads as a credential" },
    { name: "a non-loopback test upstream", args: ["--target", target, ...granted, "--test-upstream", "featherless=https://example.com", "--", "node", "probe.mjs"], says: "loopback" },
    { name: "an evidence directory outside eval-images", args: ["--target", target, "--out", join(root, "evidence"), "--", "node", "probe.mjs"], says: "--out must be" },
    { name: "an evidence directory reached through a symlink", args: ["--target", join(root, "linked"), "--out", join(root, "linked", "eval-images", "run"), "--", "node", "probe.mjs"], says: "not a plain directory" },
    { name: "an empty command", args: ["--target", target, "--"], says: "nothing to run" },
  ])("refuses $name", async ({ args, says }) => {
    const refusal = await runLauncher(args, env);
    expect(refusal.code).toBe(2);
    expect(refusal.stderr).toContain(says);
  });

  it("refuses a credential-shaped PROBE_ variable", async () => {
    const refusal = await runLauncher(["--target", target, "--", "node", "probe.mjs"], { ...env, PROBE_API_KEY: "synthetic" });
    expect(refusal.code).toBe(2);
    expect(refusal.stderr).toContain("reads as a credential");
  });
});
