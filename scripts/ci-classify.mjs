#!/usr/bin/env node

import { readFileSync, appendFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

// Documentation is a zero-install fast path. In both the full-PR classifier
// and the docs-follow-up detector, operational paths take precedence over a
// documentation-shaped extension or basename.
const DOCS_DIR_EXTENSIONS = new Set([".md", ".mdx", ".txt", ".yaml", ".yml", ".png", ".jpg", ".jpeg", ".gif", ".svg", ".webp"]);
const EXECUTABLE_BASENAME = /\.(?:test|spec|fixture|prompt|snap)\./i;
const EXECUTABLE_DIRECTORY = /(?:^|\/)(?:(?:[^/]+[-.])?fixtures?|__fixtures__|__snapshots__|snapshots?|test-data|frozen|prompts?)(?:\/|$)/i;
const TEMPLATE_EXTENSIONS = new Set([".md", ".yml", ".yaml"]);

export function isDocumentationPath(file) {
  const basename = path.posix.basename(file);
  const extension = path.posix.extname(file);
  if (file.startsWith(".github/workflows/") || file.startsWith("apps/web/public/")) return false;
  if (EXECUTABLE_BASENAME.test(basename) || EXECUTABLE_DIRECTORY.test(file)) return false;

  if (file.startsWith(".github/ISSUE_TEMPLATE/") ||
      file.startsWith(".github/PULL_REQUEST_TEMPLATE/") ||
      file === ".github/PULL_REQUEST_TEMPLATE.md") return TEMPLATE_EXTENSIONS.has(extension);
  if (file.startsWith("docs/")) return DOCS_DIR_EXTENSIONS.has(extension);

  // A new Markdown input outside the documentation tree is code unless its
  // role is known. A README in a frozen directory was already excluded.
  if (extension !== ".md") return false;
  return file.startsWith(".agents/") || file.startsWith(".codex/") ||
    /^(?:README|AGENTS|CHANGELOG|CONTRIBUTING)\.md$/.test(basename) ||
    file === "scripts/eval/chat-diagnostic/adaptive-player.md";
}

function fullSelection() {
  return {
    docs_only: false,
    docs: true,
    code: true,
    integration: true,
    engine: true,
    build: true,
    docker: true,
    safe_followup: false,
  };
}

const SHARED_BUILD_FILES = new Set([
  "package.json",
  "pnpm-lock.yaml",
  "pnpm-workspace.yaml",
  ".pnpmfile.cjs",
  ".npmrc",
]);

function isBuildConfiguration(file) {
  return SHARED_BUILD_FILES.has(file) ||
    /^(?:apps\/web\/)?tsconfig(?:\.[^/]+)?\.json$/.test(file) ||
    /^(?:apps\/web\/)?(?:next|postcss|tailwind)\.config\.[^/]+$/.test(file) ||
    /^(?:apps\/web\/)?\.(?:postcssrc(?:\.[^/]+)?|browserslistrc)$/.test(file) ||
    file === "apps/web/package.json" ||
    file === "scripts/web.mjs";
}

function any(files, predicate) {
  return files.some(predicate);
}

function matches(file, prefixes) {
  return prefixes.some((prefix) => file === prefix || file.startsWith(prefix));
}

export function classifyChanges({ files, eventName = "", safeFollowup = false }) {
  // A missing/empty PR scope is not proof of a docs-only change.
  if (eventName === "workflow_dispatch" || files.length === 0) return fullSelection();

  if (safeFollowup) {
    return {
      docs_only: true,
      docs: true,
      code: false,
      integration: false,
      engine: false,
      build: false,
      docker: false,
      safe_followup: true,
    };
  }

  const docs = any(files, isDocumentationPath);
  const codeFiles = files.filter((file) => !isDocumentationPath(file));
  const code = codeFiles.length > 0;
  const docsOnly = !code;
  const workflowChanged = any(codeFiles, (file) => file.startsWith(".github/workflows/"));

  // Every non-documentation change, including unknown paths, requires the
  // complete integration inventory. Only the benchmark is narrower.
  const integration = code;

  const engine =
    workflowChanged ||
    any(codeFiles, (file) => {
      if (matches(file, [
        "apps/web/src/server/engine/chat-",
        "apps/web/src/server/engine/prompts/chat-",
        "apps/web/src/server/engine/prompts/character-chat",
      ])) return false;
      return matches(file, [
        "apps/web/src/server/engine/",
        "apps/web/src/lib/simulation/",
        "packages/simulation-core/",
        "scripts/eval/engine-gate1/",
      ]);
    });

  // Evaluate expensive selectors only against non-documentation paths. A
  // package README must neither select a build by itself nor piggyback on an
  // otherwise unrelated code change.
  const build =
    workflowChanged ||
    any(codeFiles, (file) =>
      isBuildConfiguration(file) ||
      file.startsWith("apps/web/src/") ||
      file.startsWith("packages/"),
    );

  const docker =
    workflowChanged ||
    any(codeFiles, (file) =>
      isBuildConfiguration(file) ||
      file === "Dockerfile" ||
      file === ".dockerignore" ||
      file.startsWith("docker/") ||
      file.startsWith("docker-compose") ||
      matches(file, [
        "fly.toml",
        "drizzle/",
        "apps/web/public/",
        "scripts/db-migrate.ts",
        "scripts/db-hardening.ts",
        "scripts/db-seed.ts",
        "scripts/fixtures/harbor-house.ts",
        "scripts/auth-unlock.ts",
        "scripts/chat-trace.ts",
      ]) ||
      file.startsWith("packages/") && file.endsWith("/package.json"),
    );

  return {
    docs_only: docsOnly,
    docs,
    code,
    integration,
    engine: engine && integration,
    build,
    docker,
    safe_followup: false,
  };
}

function writeOutputs(outputPath, result) {
  for (const [key, value] of Object.entries(result)) {
    appendFileSync(outputPath, `${key}=${value}\n`);
  }
}

function main(env) {
  const files = readFileSync(env.CHANGED_FILES_FILE ?? "changed-files.txt", "utf8")
    .split(/\r?\n/)
    .filter(Boolean);
  const result = classifyChanges({
    files,
    eventName: env.EVENT_NAME ?? "",
    safeFollowup: env.SAFE_FOLLOWUP === "true",
  });
  console.log(JSON.stringify({ files, result }, null, 2));
  if (env.GITHUB_OUTPUT) writeOutputs(env.GITHUB_OUTPUT, result);
}

if (process.argv[1] !== undefined && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.env);
}
