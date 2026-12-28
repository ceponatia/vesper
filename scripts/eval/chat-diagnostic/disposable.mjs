// No app imports before the sandbox and fresh database checks. Never accept a
// supplied DSN, including for cleanup. One process, one disposable cluster.
import { spawnSync } from "node:child_process";
import { appendFileSync, existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { hostname } from "node:os";

export function requireSandbox() {
  if (globalThis.__vesperPool || Object.keys(process.env).some(key => /^(?:PG[A-Z_]+|.*DATABASE_URL)$/.test(key))) {
    throw new Error("Ambient PostgreSQL settings or an existing pool are forbidden");
  }
  if (process.env.VESPER_EVAL_SANDBOX !== "1" || process.env.HOME !== "/tmp/home" ||
      hostname() !== "vesper-eval" || !process.getuid?.() ||
      !process.env.NODE_OPTIONS?.includes("--import=file:///run/vesper-eval/preload.mjs")) {
    throw new Error("Use the trusted Vesper eval sandbox as a non-root user");
  }
  const mounts = readFileSync("/proc/self/mountinfo", "utf8").split("\n").map(line => line.split(" "));
  if (!mounts.some(m => m[4] === "/tmp" && m[m.indexOf("-") + 1] === "tmpfs") ||
      !mounts.some(m => m[4] === process.cwd() && m[5]?.split(",").includes("ro"))) {
    throw new Error("Private tmpfs and a read-only worktree are required");
  }
}

export function postgresVersion() {
  return [17, 16].find(v =>
    ["initdb", "postgres", "pg_ctl", "psql"].every(name => existsSync(`/usr/lib/postgresql/${v}/bin/${name}`)) &&
    existsSync(`/usr/share/postgresql/${v}/extension/vector.control`) &&
    existsSync(`/usr/lib/postgresql/${v}/lib/vector.so`));
}

export async function withDatabase(callback) {
  requireSandbox();
  const version = postgresVersion();
  if (!version) throw new Error("Install PostgreSQL 17 or 16 with matching pgvector under /usr");
  if (!existsSync("node_modules/.bin/tsx")) throw new Error("Install worktree dependencies first");
  const dir = mkdtempSync("/tmp/vesper-chat-");
  const data = `${dir}/data`;
  const env = { PATH: process.env.PATH, HOME: "/tmp/home", TMPDIR: "/tmp", LANG: "C.UTF-8" };
  function run(name, args, extra = {}) {
    const exe = name === "tsx" ? "./node_modules/.bin/tsx" : `/usr/lib/postgresql/${version}/bin/${name}`;
    const child = spawnSync(exe, args, { env: { ...env, ...extra }, timeout: 120_000, encoding: "utf8" });
    // Drizzle failures can include SQL, connection details and bound values.
    if (child.status !== 0) throw new Error(`Disposable database ${name} failed (${child.status ?? "timeout or launch error"})`);
    return child.stdout.trim();
  }

  try {
    run("initdb", ["-D", data, "-U", "sandbox", "--auth=trust", "--no-sync", "-E", "UTF8", "--no-locale"]);
    appendFileSync(`${data}/postgresql.conf`, `
listen_addresses = ''
unix_socket_directories = '${dir}'
unix_socket_permissions = 0700
dynamic_shared_memory_type = mmap
shared_buffers = 32MB
`);
    run("pg_ctl", ["start", "-w", "-D", data, "-l", `${dir}/pg.log`]);
    const url = `postgresql://sandbox@${encodeURIComponent(dir)}/postgres`;
    // Same entry as pnpm db:migrate (including hardening). The sandbox
    // provides tsx, not pnpm. Do not forward provider credentials to children.
    run("tsx", ["scripts/db-migrate.ts"], { DATABASE_URL: url });
    const expected = JSON.parse(readFileSync("drizzle/meta/_journal.json", "utf8")).entries.length;
    const verified = run("psql", ["-XAtw", "-h", dir, "-U", "sandbox", "-d", "postgres", "-c", `
      SELECT inet_server_addr() IS NULL AND current_setting('data_directory') = '${data}'
        AND EXISTS (SELECT FROM pg_extension WHERE extname = 'vector')
        AND (SELECT count(*) FROM drizzle.__drizzle_migrations) = ${expected}
        AND NOT EXISTS (SELECT FROM users)
        AND NOT EXISTS (SELECT FROM character_chats)
        AND NOT EXISTS (SELECT FROM character_chat_messages)
        AND NOT EXISTS (SELECT FROM facts)
        AND NOT EXISTS (SELECT FROM episodes)`]);
    if (verified !== "t") throw new Error("Disposable DB failed identity, migration or empty fixture checks");
    process.env.DATABASE_URL = url;
    return await callback();
  } finally {
    delete process.env.DATABASE_URL;
    try {
      await globalThis.__vesperPool?.end();
    } finally {
      if (existsSync(`${data}/postmaster.pid`)) run("pg_ctl", ["stop", "-w", "-m", "fast", "-D", data]);
      rmSync(dir, { recursive: true, force: true });
    }
  }
}
