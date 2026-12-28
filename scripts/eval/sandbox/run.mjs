#!/usr/bin/env node
// The eval sandbox launcher (#703). See ./README.md.
//
// Runs one command from a tree under test inside a bubblewrap sandbox that has no
// network, no host credentials and no view of the host filesystem beyond the tree
// itself (read-only), an optional writable evidence directory, and the system
// directories a Node process needs. Provider access, when granted, goes through a
// credential broker on a Unix socket: the sandbox holds only a placeholder token,
// and the broker forwards an allowlisted request to the fixed upstream with the
// real one, up to the run's declared request cap.
//
// This file, ./broker.mjs and ./preload.mjs are the trusted side. Run them from a
// reviewed checkout (the main checkout) — never from the tree under test, whose
// copy of these files is exactly as untrusted as the rest of it.
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseEnv } from "node:util";
import { PROVIDERS, requireApprovedDiagnostic, startBroker } from "./broker.mjs";

const HERE = fs.realpathSync(path.dirname(fileURLToPath(import.meta.url)));
const LAUNCHER_ROOT = path.resolve(HERE, "..", "..", "..");
const PRELOAD = path.join(HERE, "preload.mjs");
const SANDBOX_RUN = "/run/vesper-eval";
const SANDBOX_BIN = `${SANDBOX_RUN}/bin`;
const SANDBOX_PRELOAD = `${SANDBOX_RUN}/preload.mjs`;
const SANDBOX_BROKER_DIR = "/run/vesper-eval-broker";
const SANDBOX_HOME = "/tmp/home";
const PLACEHOLDER_TOKEN = "vesper-eval-brokered";
const MAX_REQUESTS_CEILING = 10_000;
const REFUSED = 2;
const LOG_PREFIX = "[eval-sandbox]";

/** Names that read as a credential. The sandbox gets provider access only through `--provider`. */
const SECRET_NAME = /(TOKEN|SECRET|PASSW|PASSPHRASE|API_?KEY|(?:^|_)KEYS?(?:_|$)|PRIVATE|CREDENTIAL|CREDS|COOKIE|SESSION|AUTH|DATABASE_URL|DSN)/i;
/** Names the launcher sets itself. */
const RESERVED_NAME = /^(PATH|HOME|TMPDIR|LANG|TERM|NODE_OPTIONS|NODE_PATH|LD_[A-Z0-9_]+|VESPER_EVAL_[A-Z0-9_]*)$/;
const VARIABLE_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
/** Env files masked inside the tree under test: `.env`, `.envrc`, `.env.<anything>`, except checked-in templates. */
const ENV_FILE = /^\.env(?:rc|\..+)?$/;
const ENV_TEMPLATE = /\.(?:example|sample|template)$/;
const UNWALKED_DIRS = new Set(["node_modules", ".git", ".next"]);

const USAGE = `usage: node <main checkout>/scripts/eval/sandbox/run.mjs --target <worktree>
         [--provider <${Object.keys(PROVIDERS).join("|")}> ... --max-requests <n>]
         [--out <dir under eval-images/>] [--env KEY=VALUE ...] [--credentials-file <path>]
         -- <command> [args...]

Runs <command> from <worktree> in a bubblewrap sandbox with no network and no host
credentials. PROBE_* variables in the launcher's environment pass through.`;

class Refusal extends Error {}

function isInside(child, parent) {
  const relative = path.relative(parent, child);
  return relative === "" || (relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative));
}

function parseArgs(argv) {
  const options = { target: undefined, providers: [], maxRequests: undefined, out: undefined, env: [], credentialsFile: undefined, testUpstreams: [], command: [], help: false };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--") {
      options.command = argv.slice(index + 1);
      break;
    }
    const equals = arg.startsWith("--") ? arg.indexOf("=") : -1;
    const flag = equals === -1 ? arg : arg.slice(0, equals);
    const value = () => {
      if (equals !== -1) return arg.slice(equals + 1);
      index += 1;
      if (index >= argv.length) throw new Refusal(`${flag} needs a value`);
      return argv[index];
    };
    switch (flag) {
      case "--target":
        options.target = value();
        break;
      case "--provider":
        options.providers.push(value());
        break;
      case "--max-requests":
        options.maxRequests = value();
        break;
      case "--out":
        options.out = value();
        break;
      case "--env":
        options.env.push(value());
        break;
      // Not `--env-file`: Node itself scans argv for that spelling, even after the script
      // name, and exits 9 on a missing path before this launcher runs.
      case "--credentials-file":
        options.credentialsFile = value();
        break;
      case "--test-upstream":
        options.testUpstreams.push(value());
        break;
      case "--help":
      case "-h":
        options.help = true;
        break;
      default:
        throw new Refusal(`unknown option ${flag}`);
    }
  }
  return options;
}

function resolveTarget(raw) {
  if (raw === undefined) throw new Refusal("--target <worktree> is required");
  let target;
  try {
    target = fs.realpathSync(raw);
  } catch {
    throw new Refusal(`--target ${raw} does not exist`);
  }
  if (!fs.statSync(target).isDirectory()) throw new Refusal(`--target ${raw} is not a directory`);
  if (isInside(HERE, target)) {
    throw new Refusal(
      "this launcher sits inside --target. Run the launcher from a separate, reviewed checkout (the main checkout), never from the tree under test",
    );
  }
  const home = os.homedir();
  if (home !== "" && isInside(home, target)) throw new Refusal("--target contains your home directory");
  return target;
}

/**
 * The evidence directory: a subdirectory of `eval-images/` in the target or in the
 * launcher's checkout. It is walked component by component from the checkout root
 * and every component must be a plain directory, because a symlink committed into the
 * tree under test (`eval-images -> ~/.ssh`) would otherwise aim the sandbox's one
 * writable bind at a host directory. No tested code runs between this walk and the
 * bind; a separate host process racing to swap a component is outside the threat
 * this guards.
 */
function resolveOut(raw, target) {
  if (raw === undefined) return undefined;
  const requested = path.resolve(raw);
  const roots = [target, LAUNCHER_ROOT];
  const root = roots.find((candidate) => {
    const base = path.join(candidate, "eval-images");
    return requested !== base && isInside(requested, base);
  });
  if (root === undefined) {
    throw new Refusal(`--out must be a directory below ${roots.map((candidate) => path.join(candidate, "eval-images")).join(" or ")}`);
  }
  let current = root;
  for (const part of path.relative(root, requested).split(path.sep)) {
    current = path.join(current, part);
    let stat;
    try {
      stat = fs.lstatSync(current);
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
      fs.mkdirSync(current);
      continue;
    }
    if (stat.isSymbolicLink() || !stat.isDirectory()) throw new Refusal(`--out component ${current} is not a plain directory`);
  }
  return requested;
}

function resolveGrants(options, target) {
  const names = [...new Set(options.providers)];
  for (const name of names) {
    if (!Object.hasOwn(PROVIDERS, name)) throw new Refusal(`unknown provider ${name} (known: ${Object.keys(PROVIDERS).join(", ")})`);
  }
  if (names.length === 0) {
    if (options.maxRequests !== undefined) throw new Refusal("--max-requests has no effect without --provider");
    if (options.testUpstreams.length > 0) throw new Refusal("--test-upstream has no effect without --provider");
    return { grants: new Map(), maxRequests: 0, overrides: {} };
  }
  const raw = options.maxRequests;
  if (raw === undefined) throw new Refusal("--max-requests <n> is required with --provider: it is the run's declared request cap");
  const maxRequests = Number(raw);
  if (!/^\d+$/.test(raw) || maxRequests < 1 || maxRequests > MAX_REQUESTS_CEILING) {
    throw new Refusal(`--max-requests must be an integer from 1 to ${MAX_REQUESTS_CEILING}`);
  }

  const envFile = path.resolve(options.credentialsFile ?? path.join(LAUNCHER_ROOT, ".env"));
  if (isInside(envFile, target)) throw new Refusal("--credentials-file must not come from the tree under test");
  let fileValues;
  const fromFile = (name) => {
    if (fileValues === undefined) {
      try {
        fileValues = parseEnv(fs.readFileSync(envFile, "utf8"));
      } catch {
        fileValues = {};
      }
    }
    return fileValues[name];
  };
  const grants = new Map();
  for (const name of names) {
    const { tokenEnv } = PROVIDERS[name];
    const token = process.env[tokenEnv]?.trim() || fromFile(tokenEnv)?.trim();
    if (!token) {
      throw new Refusal(`no ${tokenEnv} for provider ${name} in the launcher's environment or ${envFile}. Stop and report; do not fetch one`);
    }
    grants.set(name, token);
  }

  const overrides = {};
  for (const entry of options.testUpstreams) {
    const separator = entry.indexOf("=");
    const name = separator > 0 ? entry.slice(0, separator) : "";
    if (!grants.has(name)) throw new Refusal(`--test-upstream names a provider this run does not grant: ${name}`);
    let url;
    try {
      url = new URL(entry.slice(separator + 1));
    } catch {
      throw new Refusal("--test-upstream needs <provider>=<http://127.0.0.1:port>");
    }
    const loopback = url.hostname === "127.0.0.1" || url.hostname === "[::1]" || url.hostname === "localhost";
    if (url.protocol !== "http:" || !loopback || url.pathname !== "/" || url.search !== "" || url.username !== "") {
      throw new Refusal("--test-upstream must be a bare loopback http origin");
    }
    overrides[name] = url.origin;
  }
  return { grants, maxRequests, overrides };
}

function checkVariableName(name, source) {
  if (!VARIABLE_NAME.test(name)) throw new Refusal(`${source} ${name} is not a valid variable name`);
  if (RESERVED_NAME.test(name)) throw new Refusal(`${source} ${name} is set by the launcher`);
  if (SECRET_NAME.test(name)) {
    throw new Refusal(`${source} ${name} reads as a credential; a sandboxed run gets provider access only through --provider`);
  }
}

function passedVariables(options) {
  const variables = {};
  for (const [name, value] of Object.entries(process.env)) {
    if (!name.startsWith("PROBE_") || value === undefined) continue;
    checkVariableName(name, "environment variable");
    variables[name] = value;
  }
  for (const pair of options.env) {
    const separator = pair.indexOf("=");
    if (separator <= 0) throw new Refusal("--env needs KEY=VALUE");
    const name = pair.slice(0, separator);
    checkVariableName(name, "--env");
    variables[name] = pair.slice(separator + 1);
  }
  return variables;
}

/** Regular env files anywhere in the target outside node_modules/.git/.next; each is replaced by /dev/null in the sandbox. */
function envFilesIn(target) {
  const found = [];
  const walk = (dir) => {
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (!UNWALKED_DIRS.has(entry.name)) walk(full);
      } else if (entry.isFile() && ENV_FILE.test(entry.name) && !ENV_TEMPLATE.test(entry.name)) {
        found.push(full);
      }
    }
  };
  walk(target);
  return found;
}

/** The launcher's PATH without empty, relative, or in-target entries: the only PATH any host-side process gets. */
function hostPathEntries(target) {
  return (process.env.PATH ?? "").split(path.delimiter).filter((dir) => {
    if (dir === "" || !path.isAbsolute(dir) || isInside(dir, target)) return false;
    try {
      return !isInside(fs.realpathSync(dir), target);
    } catch {
      return false;
    }
  });
}

/**
 * Resolve a host tool to an absolute path from the LAUNCHER's own PATH, skipping
 * relative entries and anything inside the target. Every host-side spawn uses the
 * result: a bare command name would be resolved against the spawn's `env.PATH`, and
 * the sandbox's PATH starts with the target's `node_modules/.bin`, so a tree under
 * test could otherwise plant `node_modules/.bin/bwrap` and run on the host before
 * the sandbox exists. Returns null when the tool is not installed.
 */
function hostTool(name, target) {
  for (const dir of hostPathEntries(target)) {
    const candidate = path.join(dir, name);
    let real;
    try {
      real = fs.realpathSync(candidate);
      fs.accessSync(real, fs.constants.X_OK);
    } catch {
      continue;
    }
    if (isInside(candidate, target) || isInside(real, target) || !fs.statSync(real).isFile()) continue;
    return real;
  }
  return null;
}

/**
 * git run by the trusted side against trusted metadata, with no inherited GIT_* steering
 * and no fsmonitor or hooks. Its PATH is `hostPathEntries`: `git status` in the target
 * can run a filter driver from the operator's git config through `sh`, and a relative
 * PATH entry would resolve that driver inside the tree under test.
 */
function trustedGit(host, args) {
  if (host.git === null) return null;
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith("GIT_")));
  env.PATH = host.path;
  env.GIT_OPTIONAL_LOCKS = "0";
  env.GIT_TERMINAL_PROMPT = "0";
  const result = spawnSync(host.git, ["-c", "core.fsmonitor=false", "-c", "core.hooksPath=/dev/null", ...args], {
    encoding: "utf8",
    env,
    timeout: 30_000,
  });
  return result.status === 0 ? result.stdout : null;
}

/**
 * The build under test, read from the LAUNCHER's repository rather than from the
 * target: a `.git` file inside the tree under test is attacker-controlled and could
 * point git at a gitdir whose config runs a command on `git status`.
 */
function buildUnderTest(host, target) {
  const result = { commit: null, branch: null, dirtyEntries: null, registeredWorktree: false };
  const list = trustedGit(host, ["-C", LAUNCHER_ROOT, "worktree", "list", "--porcelain"]);
  if (list === null) return result;
  for (const block of list.split("\n\n")) {
    const lines = block.split("\n");
    const worktree = lines.find((line) => line.startsWith("worktree "))?.slice("worktree ".length);
    if (worktree === undefined) continue;
    let real;
    try {
      real = fs.realpathSync(worktree);
    } catch {
      continue;
    }
    if (real !== target) continue;
    result.registeredWorktree = true;
    result.commit = lines.find((line) => line.startsWith("HEAD "))?.slice("HEAD ".length) ?? null;
    result.branch = lines.find((line) => line.startsWith("branch "))?.slice("branch ".length) ?? null;
  }
  if (!result.registeredWorktree) return result;
  const common = trustedGit(host, ["-C", LAUNCHER_ROOT, "rev-parse", "--path-format=absolute", "--git-common-dir"])?.trim();
  if (!common) return result;
  const adminRoot = path.join(common, "worktrees");
  let ids = [];
  try {
    ids = fs.readdirSync(adminRoot);
  } catch {
    return result;
  }
  for (const id of ids) {
    let pointsAt;
    try {
      pointsAt = fs.realpathSync(path.dirname(fs.readFileSync(path.join(adminRoot, id, "gitdir"), "utf8").trim()));
    } catch {
      continue;
    }
    if (pointsAt !== target) continue;
    const status = trustedGit(host, [
      "--git-dir",
      path.join(adminRoot, id),
      "--work-tree",
      target,
      "status",
      "--porcelain=v1",
      "--untracked-files=all",
      "--ignore-submodules=all",
    ]);
    if (status !== null) result.dirtyEntries = status.split("\n").filter((line) => line !== "").length;
  }
  return result;
}

function launcherState(host) {
  const commit = trustedGit(host, ["-C", LAUNCHER_ROOT, "rev-parse", "HEAD"])?.trim() ?? null;
  const status = trustedGit(host, ["-C", LAUNCHER_ROOT, "status", "--porcelain=v1", "--", path.relative(LAUNCHER_ROOT, HERE)]);
  return { path: HERE, commit, modified: status === null ? null : status.trim() !== "" };
}

function requireBubblewrap(target) {
  if (process.platform !== "linux") throw new Refusal("the eval sandbox needs Linux and bubblewrap");
  const bwrap = hostTool("bwrap", target);
  const probe = bwrap === null ? null : spawnSync(bwrap, ["--version"], { encoding: "utf8" });
  if (probe === null || probe.error !== undefined || probe.status !== 0) {
    throw new Refusal("bubblewrap (bwrap) is not installed; see scripts/eval/sandbox/README.md");
  }
  return bwrap;
}

/** A private run directory. Unix socket paths are capped near 108 bytes, so a long TMPDIR falls back to /tmp. */
function makeRunDir() {
  const base = path.join(os.tmpdir(), "vesper-eval-");
  const dir = fs.mkdtempSync(base.length > 60 ? "/tmp/vesper-eval-" : base);
  fs.chmodSync(dir, 0o700);
  return dir;
}

function systemBinds() {
  const args = ["--ro-bind", "/usr", "/usr"];
  for (const dir of ["/bin", "/sbin", "/lib", "/lib32", "/lib64", "/libx32"]) {
    let stat;
    try {
      stat = fs.lstatSync(dir);
    } catch {
      continue;
    }
    if (stat.isSymbolicLink()) args.push("--symlink", fs.readlinkSync(dir), dir);
    else if (stat.isDirectory()) args.push("--ro-bind", dir, dir);
  }
  // The dynamic loader's cache and the zone file; nothing else from the host's /etc.
  for (const file of ["/etc/ld.so.cache", "/etc/ld.so.conf", "/etc/ld.so.conf.d", "/etc/localtime", "/etc/alternatives"]) {
    if (fs.existsSync(file)) args.push("--ro-bind", file, file);
  }
  return args;
}

/**
 * What the sandbox must not see inside the target: every env file and the git
 * metadata (a clone's `.git/config` can hold a credential; a worktree's `.git` file
 * names the host repository). A masked file reads as empty — `emptyFile` is a
 * zero-byte regular file, because bubblewrap mounts binds `nodev` and a bound
 * /dev/null would read as EACCES. The build under test comes from `buildUnderTest`.
 */
function masksFor(target, emptyFile) {
  const masks = envFilesIn(target).map((file) => ({ path: file, args: ["--ro-bind", emptyFile, file] }));
  const gitPath = path.join(target, ".git");
  try {
    const stat = fs.lstatSync(gitPath);
    if (stat.isDirectory()) masks.push({ path: gitPath, args: ["--tmpfs", gitPath] });
    else if (stat.isFile()) masks.push({ path: gitPath, args: ["--ro-bind", emptyFile, gitPath] });
  } catch {
    // no .git — nothing to mask
  }
  return masks;
}

/** Only regular files and directories survive in the evidence directory; a symlink there could point a later reader at a host file. */
function sanitizeOutput(out) {
  const removed = [];
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (!entry.isFile()) {
        fs.rmSync(full, { force: true });
        removed.push(path.relative(out, full));
      }
    }
  };
  walk(out);
  return removed;
}

function parseStatus(text) {
  const entries = [];
  for (const line of text.split("\n")) {
    if (line.trim() === "") continue;
    try {
      entries.push(JSON.parse(line));
    } catch {
      // bwrap writes one JSON object per line; anything else is not status
    }
  }
  return entries;
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  if (options.help) {
    console.log(USAGE);
    return 0;
  }
  if (options.command.length === 0) throw new Refusal("nothing to run: put the command after --");
  const target = resolveTarget(options.target);
  if (options.providers.includes("chat-diagnostic")) {
    try {
      requireApprovedDiagnostic(passedVariables(options));
    } catch (error) {
      throw new Refusal(error.message);
    }
  }
  const { grants, maxRequests, overrides } = resolveGrants(options, target);
  const variables = passedVariables(options);
  const out = resolveOut(options.out, target);
  const bwrap = requireBubblewrap(target);
  const host = { git: hostTool("git", target), path: hostPathEntries(target).join(path.delimiter) };

  const launcher = launcherState(host);
  if (launcher.modified) console.error(`${LOG_PREFIX} warning: the launcher in ${HERE} has uncommitted changes`);
  const build = buildUnderTest(host, target);
  if (grants.has("chat-diagnostic") && (
    !out || variables.PROBE_OUT !== out || launcher.modified !== false ||
    !build.registeredWorktree || build.dirtyEntries !== 0 || !build.commit ||
    variables.PROBE_REVISION !== build.commit || variables.PROBE_REQUESTS !== String(maxRequests) ||
    options.command.length !== 3 || options.command[0] !== "tsx" ||
    options.command[1] !== "scripts/eval/chat-diagnostic/run.mjs" || options.command[2] !== "--live"
  )) throw new Refusal("Diagnostic requires a reviewed clean revision, matching caps, output path and exact command");
  const runDir = makeRunDir();
  const startedAt = new Date();
  let broker;
  let brokerClosed = false;
  try {
    const passwd = path.join(runDir, "passwd");
    const group = path.join(runDir, "group");
    const uid = process.getuid?.() ?? 1000;
    const gid = process.getgid?.() ?? 1000;
    fs.writeFileSync(passwd, `sandbox:x:${uid}:${gid}:sandbox:${SANDBOX_HOME}:/bin/sh\n`);
    fs.writeFileSync(group, `sandbox:x:${gid}:\n`);
    const emptyFile = path.join(runDir, "empty");
    fs.writeFileSync(emptyFile, "", { mode: 0o444 });
    const masks = masksFor(target, emptyFile);

    const env = {
      PATH: [path.join(target, "node_modules", ".bin"), SANDBOX_BIN, "/usr/local/bin", "/usr/bin", "/bin"].join(":"),
      HOME: SANDBOX_HOME,
      TMPDIR: "/tmp",
      LANG: "C.UTF-8",
      NODE_OPTIONS: `--import=file://${SANDBOX_PRELOAD}`,
      VESPER_EVAL_SANDBOX: "1",
      ...variables,
    };
    if (process.env.TERM) env.TERM = process.env.TERM;
    const brokerArgs = [];
    if (grants.size > 0) {
      const brokerDir = path.join(runDir, "broker");
      fs.mkdirSync(brokerDir, { mode: 0o700 });
      broker = await startBroker({ socketPath: path.join(brokerDir, "broker.sock"), grants, maxRequests, diagnosticEnv: variables, upstreamOverrides: overrides });
      brokerArgs.push("--bind", brokerDir, SANDBOX_BROKER_DIR);
      if (grants.has("chat-diagnostic")) env.VESPER_EVAL_DIAGNOSTIC_REVISION = build.commit;
      env.VESPER_EVAL_BROKER_SOCKET = `${SANDBOX_BROKER_DIR}/broker.sock`;
      env.VESPER_EVAL_BROKER_ORIGINS = [...grants.keys()].map((name) => `${name}=${PROVIDERS[name].origin}`).join(",");
      // EVERY provider's credential variable holds the placeholder, granted or not. The
      // application falls back to demo replies when OPENROUTER_API_KEY is unset
      // (`isDemoMode`), which would turn a Featherless-only run into a silent measurement
      // of the demo stub; with the placeholder it takes its live path, and a provider the
      // run did not grant fails loudly because nothing routes it out.
      // The diagnostic grant is broker-only. Its client uses the same
      // OpenRouter placeholder as ordinary Chat.
      for (const provider of [PROVIDERS.openrouter, PROVIDERS.featherless]) env[provider.tokenEnv] = PLACEHOLDER_TOKEN;
    }

    const args = [
      "--unshare-all",
      "--unshare-user",
      "--disable-userns",
      "--cap-drop",
      "ALL",
      "--die-with-parent",
      "--new-session",
      "--hostname",
      "vesper-eval",
      ...systemBinds(),
      "--ro-bind",
      passwd,
      "/etc/passwd",
      "--ro-bind",
      group,
      "/etc/group",
      "--proc",
      "/proc",
      "--dev",
      "/dev",
      "--tmpfs",
      "/tmp",
      "--dir",
      SANDBOX_HOME,
      "--ro-bind",
      fs.realpathSync(process.execPath),
      `${SANDBOX_BIN}/node`,
      "--ro-bind",
      PRELOAD,
      SANDBOX_PRELOAD,
      "--ro-bind",
      target,
      target,
      ...masks.flatMap((mask) => mask.args),
      ...(out === undefined ? [] : ["--bind", out, out]),
      ...brokerArgs,
      "--chdir",
      target,
      "--json-status-fd",
      "3",
      "--",
      ...options.command,
    ];

    // stdout/stderr go through pipes this process owns: an inherited descriptor to a
    // host file could be reopened read-only from inside through /proc/self/fd.
    // `bwrap` is an absolute path from hostTool: with a bare name, Node would search
    // this sandbox env's PATH, which starts inside the tree under test.
    const child = spawn(bwrap, args, { env, stdio: ["ignore", "pipe", "pipe", "pipe"] });
    child.stdout.pipe(process.stdout);
    child.stderr.pipe(process.stderr);
    let statusText = "";
    child.stdio[3].setEncoding("utf8");
    child.stdio[3].on("data", (chunk) => {
      statusText += chunk;
    });
    const forward = (signal) => child.kill(signal);
    process.on("SIGINT", forward);
    process.on("SIGTERM", forward);
    const exit = await new Promise((resolve, reject) => {
      child.once("error", reject);
      child.once("close", (code, signal) => resolve({ code, signal }));
    });
    process.off("SIGINT", forward);
    process.off("SIGTERM", forward);

    const status = parseStatus(statusText);
    const started = status.some((entry) => "child-pid" in entry);
    const reported = status.find((entry) => "exit-code" in entry)?.["exit-code"];
    const exitCode = !started ? REFUSED : typeof reported === "number" ? reported : (exit.code ?? 1);
    if (!started) console.error(`${LOG_PREFIX} bubblewrap could not build the sandbox (its message is above); see scripts/eval/sandbox/README.md`);

    if (broker !== undefined) {
      await broker.close();
      brokerClosed = true;
    }
    const removed = out === undefined ? [] : sanitizeOutput(out);
    const finishedAt = new Date();
    const manifest = {
      type: "vesper-eval-sandbox-run",
      launcher,
      target: { path: target, ...build },
      command: options.command,
      providers: [...grants.keys()],
      maxRequests: grants.size > 0 ? maxRequests : null,
      passedVariables: Object.keys(variables).sort(),
      maskedPaths: masks.map((mask) => path.relative(target, mask.path)),
      broker: broker?.stats ?? null,
      sandboxStarted: started,
      exitCode,
      outputRemoved: removed,
      startedAt: startedAt.toISOString(),
      finishedAt: finishedAt.toISOString(),
      durationMs: finishedAt.getTime() - startedAt.getTime(),
    };
    const forwarded = broker?.stats.forwarded ?? 0;
    const refused = broker === undefined ? 0 : Object.values(broker.stats.refused).reduce((sum, count) => sum + count, 0);
    if (out !== undefined) {
      const manifestPath = path.join(out, "sandbox-run.json");
      fs.rmSync(manifestPath, { recursive: true, force: true });
      fs.writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
      console.error(`${LOG_PREFIX} exit ${exitCode}; provider requests forwarded ${forwarded}/${maxRequests}, refused ${refused}; manifest ${manifestPath}`);
    } else {
      console.error(`${LOG_PREFIX} exit ${exitCode}; provider requests forwarded ${forwarded}/${maxRequests}, refused ${refused}`);
      console.error(`${LOG_PREFIX} manifest ${JSON.stringify(manifest)}`);
    }
    if (removed.length > 0) console.error(`${LOG_PREFIX} removed ${removed.length} non-regular file(s) from ${out}`);
    return exitCode;
  } finally {
    if (broker !== undefined && !brokerClosed) await broker.close();
    fs.rmSync(runDir, { recursive: true, force: true });
  }
}

main().then(
  (code) => {
    process.exitCode = code;
  },
  (error) => {
    if (error instanceof Refusal) {
      console.error(`${LOG_PREFIX} refused: ${error.message}`);
      console.error(USAGE);
    } else {
      console.error(`${LOG_PREFIX} failed: ${error instanceof Error ? error.message : String(error)}`);
    }
    process.exitCode = REFUSED;
  },
);
