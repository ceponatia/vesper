#!/usr/bin/env node
// CI launcher for one full-inventory integration shard. Vitest owns discovery
// and sharding. This script resets one disposable database, records the plan
// and effective environment, then leaves evidence for the aggregate verifier.

import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { POLICY_VERSION, integrationCensus, inventoryHash, repositoryRoot, trackedFiles } from "./integration-policy.mjs";

export const EVIDENCE_SCHEMA = "vesper.integration-evidence";
export const EVIDENCE_VERSION = 2;
export const MAX_SHARDS = 16;
export const DEFAULT_OUT_DIR = "integration-evidence";
export const DEFAULT_DATABASE_SERVER = "postgresql://vesper:vesper_dev_password@localhost:5435";
export const INTEGRATION_DATABASE_NAME = "vesper_ci_integration";
const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "::1", "[::1]"]);
const USAGE = "usage: node scripts/ci-integration.mjs [--shard=<i>/<n>] [--out=<dir>]";

export function parseShard(text) {
  const match = /^([1-9]\d*)\/([1-9]\d*)$/.exec(text ?? "");
  if (match === null) throw new Error(`--shard must look like 1/2, got ${JSON.stringify(text)}`);
  const index = Number(match[1]);
  const count = Number(match[2]);
  if (index > count) throw new Error(`--shard index ${index} is greater than its count ${count}`);
  if (count > MAX_SHARDS) throw new Error(`--shard count ${count} exceeds ${MAX_SHARDS}`);
  return { index, count };
}

export function parseLauncherArgs(argv) {
  const { values } = parseArgs({
    args: argv,
    options: { shard: { type: "string" }, out: { type: "string" } },
    strict: true,
    allowPositionals: false,
  });
  const out = values.out ?? DEFAULT_OUT_DIR;
  if (out === "" || out === "." || path.isAbsolute(out) || out.split(/[\\/]/).includes("..")) {
    throw new Error(`--out must be a relative directory inside the repository, got ${JSON.stringify(out)}`);
  }
  return { shard: parseShard(values.shard ?? "1/1"), out };
}

export function databaseTarget(serverUrl, name = INTEGRATION_DATABASE_NAME) {
  let url;
  try {
    url = new URL(serverUrl);
  } catch {
    throw new Error("the integration database server is not a valid URL");
  }
  if (url.protocol !== "postgres:" && url.protocol !== "postgresql:") {
    throw new Error(`the integration database server must be a postgres URL, got ${url.protocol}`);
  }
  if (!LOCAL_HOSTS.has(url.hostname)) {
    throw new Error(`refusing a non-local integration database host (${url.hostname}); CI databases live on the disposable local service`);
  }
  if (url.pathname !== "" && url.pathname !== "/") throw new Error("the integration database server URL must not name a database; the launcher owns the database name");
  if (name !== INTEGRATION_DATABASE_NAME) throw new Error(`refusing a database name other than ${INTEGRATION_DATABASE_NAME}`);
  const admin = new URL(url);
  admin.pathname = "/postgres";
  const target = new URL(url);
  target.pathname = `/${name}`;
  return { adminUrl: admin.toString(), url: target.toString(), name, host: `${url.hostname}:${url.port === "" ? "5432" : url.port}` };
}

export function buildVitestArgs({ shard, reportFile, passWithNoTests }) {
  return [
    "exec",
    "vitest",
    "run",
    "--project=app-int",
    "--no-file-parallelism",
    `--shard=${shard.index}/${shard.count}`,
    "--reporter=default",
    "--reporter=json",
    `--outputFile.json=${reportFile}`,
    ...(passWithNoTests ? ["--passWithNoTests"] : []),
  ];
}

export function buildChildEnv(baseEnv, { databaseUrl }) {
  const env = { ...baseEnv };
  delete env.NODE_ENV;
  env.DATABASE_URL = databaseUrl;
  env.REQUIRE_INTEGRATION_DB = "true";
  return env;
}

export function describeEnvironment(env) {
  return { requireIntegrationDb: env.REQUIRE_INTEGRATION_DB === "true" };
}

export function listDifference(expected, actual) {
  const want = new Set(expected);
  const have = new Set(actual);
  return {
    missing: [...want].filter((file) => !have.has(file)).sort(),
    unexpected: [...have].filter((file) => !want.has(file)).sort(),
  };
}

function duplicates(files) {
  const seen = new Set();
  const repeated = new Set();
  for (const file of files) {
    if (seen.has(file)) repeated.add(file);
    seen.add(file);
  }
  return [...repeated].sort();
}

export function checkPlan({ census, plan, shard }) {
  const problems = [];
  for (const [label, files] of [["discovered inventory", plan.files], ["shard plan", plan.shardFiles]]) {
    for (const file of duplicates(files)) problems.push(`${label} lists ${file} more than once`);
  }
  const inventoryDiff = listDifference(census.universe, plan.files);
  for (const file of inventoryDiff.missing) problems.push(`tracked integration suite not discovered by Vitest: ${file}`);
  for (const file of inventoryDiff.unexpected) problems.push(`Vitest discovered an untracked or unexpected integration file: ${file}`);
  const inventory = new Set(plan.files);
  for (const file of plan.shardFiles) {
    if (!inventory.has(file)) problems.push(`shard ${shard.index}/${shard.count} plans ${file}, which is outside the integration inventory`);
  }
  return problems;
}

function gitHead(root) {
  const result = spawnSync("git", ["rev-parse", "HEAD"], { cwd: root, encoding: "utf8" });
  return result.status === 0 ? result.stdout.trim() : null;
}

function runStep(label, command, args, { cwd, env }) {
  const started = Date.now();
  console.log(`::group::${label}`);
  const result = spawnSync(command, args, { cwd, env, stdio: "inherit" });
  console.log("::endgroup::");
  return {
    step: label,
    status: result.status === 0 ? "ok" : "failed",
    exitCode: result.status,
    signal: result.signal,
    error: result.error?.message ?? null,
    durationMs: Date.now() - started,
  };
}

async function dropDatabase(target) {
  const { default: pg } = await import("pg");
  const client = new pg.Client({ connectionString: target.adminUrl });
  await client.connect();
  try {
    await client.query(`DROP DATABASE IF EXISTS "${target.name}" WITH (FORCE)`);
  } finally {
    await client.end();
  }
}

function readJson(file) {
  return JSON.parse(readFileSync(file, "utf8"));
}

function runPlan({ root, batchDir, env, shard }) {
  const out = path.join(batchDir, "plan.json");
  const args = [path.join(root, "scripts", "integration-plan.mjs"), `--out=${out}`, `--shard=${shard.index}/${shard.count}`];
  const step = runStep("plan", process.execPath, args, { cwd: root, env });
  return { step, plan: step.status === "ok" && existsSync(out) ? readJson(out) : null };
}

function newEnvelope({ options, env, root }) {
  const attempt = Number(env.GITHUB_RUN_ATTEMPT);
  return {
    schema: EVIDENCE_SCHEMA, version: EVIDENCE_VERSION, shard: options.shard, root,
    checkout: { sha: gitHead(root), prHead: env.PR_HEAD_SHA || null, prBase: env.PR_BASE_SHA || null },
    run: { id: env.GITHUB_RUN_ID || null, attempt: Number.isInteger(attempt) && attempt > 0 ? attempt : null, job: env.GITHUB_JOB || null },
    policy: { version: POLICY_VERSION, hash: null }, universe: { files: [], hash: null }, inventory: { files: [], hash: null }, planned: [],
    database: null, environment: null, argv: [], setup: { status: "pending", steps: [], problems: [] },
    execution: { status: "not-run", exitCode: null, signal: null, durationMs: null, report: null }, startedAt: new Date().toISOString(), finishedAt: null,
  };
}

async function runBatch(options, env) {
  const root = repositoryRoot();
  process.chdir(root);
  const batchDir = path.join(root, options.out);
  mkdirSync(batchDir, { recursive: true });
  const envelope = newEnvelope({ options, env, root });
  const envelopePath = path.join(batchDir, "envelope.json");
  const planPath = path.join(batchDir, "plan.json");
  const reportPath = path.join(batchDir, "report.json");
  for (const file of [envelopePath, planPath, reportPath]) rmSync(file, { force: true });
  const finish = (exitCode) => {
    envelope.finishedAt = new Date().toISOString();
    writeFileSync(envelopePath, `${JSON.stringify(envelope, null, 2)}\n`);
    console.log(`[ci-integration] ${options.shard.index}/${options.shard.count}: setup ${envelope.setup.status}, execution ${envelope.execution.status}, ${envelope.planned.length} planned file(s) -> ${path.relative(root, envelopePath)}`);
    for (const problem of envelope.setup.problems) console.error(`[ci-integration] ${problem}`);
    return exitCode;
  };
  const setupFailed = (problems) => {
    envelope.setup.status = "failed";
    envelope.setup.problems.push(...problems);
    return finish(1);
  };

  const census = integrationCensus(trackedFiles(root));
  envelope.policy.hash = census.policyHash;
  envelope.universe = { files: census.universe, hash: census.universeHash };
  if (census.problems.length > 0) return setupFailed(census.problems);
  let target;
  try {
    target = databaseTarget(env.INTEGRATION_DATABASE_SERVER || DEFAULT_DATABASE_SERVER);
  } catch (error) {
    return setupFailed([error instanceof Error ? error.message : String(error)]);
  }
  envelope.database = { name: target.name, host: target.host };
  const childEnv = buildChildEnv(env, { databaseUrl: target.url });
  try {
    await dropDatabase(target);
    envelope.setup.steps.push({ step: "drop database", status: "ok" });
  } catch (error) {
    envelope.setup.steps.push({ step: "drop database", status: "failed" });
    return setupFailed([`could not reset ${target.name}: ${error instanceof Error ? error.message : String(error)}`]);
  }
  for (const [label, script] of [["create database", "db:create"], ["migrate from zero", "db:migrate"]]) {
    const step = runStep(label, "pnpm", [script], { cwd: root, env: childEnv });
    envelope.setup.steps.push(step);
    if (step.status !== "ok") return setupFailed([`${label} failed for ${target.name}`]);
  }
  const plan = runPlan({ root, batchDir, env: childEnv, shard: options.shard });
  envelope.setup.steps.push(plan.step);
  if (plan.plan === null) return setupFailed(["Vitest planning failed"]);
  envelope.inventory = { files: plan.plan.files, hash: inventoryHash(plan.plan.files) };
  envelope.planned = plan.plan.shardFiles;
  const planProblems = checkPlan({ census, plan: plan.plan, shard: options.shard });
  if (planProblems.length > 0) return setupFailed(planProblems);
  envelope.setup.status = "ok";
  envelope.environment = describeEnvironment(childEnv);
  if (envelope.planned.length === 0) {
    envelope.execution = { status: "no-work", exitCode: null, signal: null, durationMs: 0, report: null };
    return finish(0);
  }
  const reportFile = path.join(batchDir, "report.json");
  const args = buildVitestArgs({ shard: options.shard, reportFile, passWithNoTests: envelope.inventory.files.length < options.shard.count });
  envelope.argv = ["pnpm", ...args];
  const started = Date.now();
  const result = spawnSync("pnpm", args, { cwd: root, env: childEnv, stdio: "inherit" });
  const reportExists = existsSync(reportFile);
  envelope.execution = {
    status: result.status === 0 && reportExists ? "passed" : "failed",
    exitCode: result.status,
    signal: result.signal,
    error: result.error?.message ?? null,
    durationMs: Date.now() - started,
    report: reportExists ? "report.json" : null,
  };
  return finish(envelope.execution.status === "passed" ? 0 : 1);
}

async function main(argv, env) {
  try {
    return await runBatch(parseLauncherArgs(argv), env);
  } catch (error) {
    console.error(`${USAGE}\n${error instanceof Error ? error.message : String(error)}`);
    return 2;
  }
}

if (process.argv[1] !== undefined && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) process.exitCode = await main(process.argv.slice(2), process.env);
