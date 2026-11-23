#!/usr/bin/env node
// The application integration inventory shared by root Vitest, the CI launcher
// and the evidence verifier. It discovers every `*.int.test.ts` under
// `apps/web/src/` and `scripts/`; ordinary suites join the gate without a list.

import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const POLICY_VERSION = 2;
export const APPLICATION_INTEGRATION_ROOTS = Object.freeze(["apps/web/src/", "scripts/"]);
export const APPLICATION_INTEGRATION_SUFFIX = ".int.test.ts";
export const APPLICATION_INTEGRATION_INCLUDE = Object.freeze(
  APPLICATION_INTEGRATION_ROOTS.map((root) => `${root}**/*${APPLICATION_INTEGRATION_SUFFIX}`),
);

export function isApplicationIntegrationPath(file) {
  return (
    typeof file === "string" &&
    file.endsWith(APPLICATION_INTEGRATION_SUFFIX) &&
    APPLICATION_INTEGRATION_ROOTS.some((root) => file.startsWith(root)) &&
    !file.split("/").includes("node_modules")
  );
}

export function looksLikeIntegrationTest(file) {
  return /\.int\.(test|spec)\.[cm]?[jt]sx?$/.test(file);
}

export function isPackageOwnedPath(file) {
  return file.startsWith("packages/");
}

function sortedUnique(files) {
  return [...new Set(files)].sort();
}

export function reconcileTrackedIntegrationFiles(tracked) {
  const universe = [];
  const misplaced = [];
  for (const file of tracked) {
    if (isApplicationIntegrationPath(file)) universe.push(file);
    else if (looksLikeIntegrationTest(file) && !isPackageOwnedPath(file)) misplaced.push(file);
  }
  return { universe: sortedUnique(universe), misplaced: sortedUnique(misplaced) };
}

function sha256(text) {
  return createHash("sha256").update(text).digest("hex");
}

export function policyHash() {
  return sha256(
    JSON.stringify({ version: POLICY_VERSION, roots: APPLICATION_INTEGRATION_ROOTS, suffix: APPLICATION_INTEGRATION_SUFFIX }),
  );
}

export function inventoryHash(files) {
  return sha256([...files].sort().join("\n"));
}

export function trackedFiles(cwd) {
  const output = execFileSync("git", ["ls-files", "-z"], { cwd, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  return output.split("\0").filter((line) => line !== "");
}

export function integrationCensus(tracked) {
  const { universe, misplaced } = reconcileTrackedIntegrationFiles(tracked);
  const problems = [
    ...(universe.length === 0 ? ["the application integration universe is empty"] : []),
    ...misplaced.map((file) => `integration-looking file outside the application roots (it would never run): ${file}`),
  ];
  return { universe, misplaced, problems, policyHash: policyHash(), universeHash: inventoryHash(universe) };
}

export function repositoryRoot() {
  return path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
}

function main(argv) {
  const [command, ...flags] = argv;
  if (command !== "census" || flags.some((flag) => flag !== "--json")) {
    console.error("usage: node scripts/integration-policy.mjs census [--json]");
    return 2;
  }
  const census = integrationCensus(trackedFiles(repositoryRoot()));
  if (flags.includes("--json")) console.log(JSON.stringify(census, null, 2));
  else {
    console.log(`application integration suites: ${census.universe.length}`);
    console.log(`policy hash: ${census.policyHash}`);
    console.log(`universe hash: ${census.universeHash}`);
    for (const problem of census.problems) console.error(`problem: ${problem}`);
  }
  return census.problems.length === 0 ? 0 : 1;
}

if (process.argv[1] !== undefined && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = main(process.argv.slice(2));
}
