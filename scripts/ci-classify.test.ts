import { describe, expect, it } from "vitest";

import { classifyChanges, isDocumentationPath } from "./ci-classify.mjs";
import type { CiClassification } from "./ci-classify.mjs";

describe("CI path classification: per-file gate selection", () => {
  it.each<[string, string[], Partial<CiClassification>]>([
    ["auth changes require the full integration gate", ["apps/web/src/server/auth/credential-guard.ts"], { code: true, integration: true }],
    ["chat engine glue is excluded from the narrow engine gate but not integration", ["apps/web/src/server/engine/chat-garments.ts"], { integration: true, engine: false }],
    ["chat system prompts are excluded from engine but not integration", ["apps/web/src/server/engine/prompts/chat-system.ts"], { integration: true, engine: false }],
    ["character-chat prompts require integration", ["apps/web/src/server/engine/prompts/character-chat.ts"], { integration: true }],
    ["memory changes require the full integration gate", ["apps/web/src/server/memory/retrieve.ts"], { integration: true }],
    ["reference-extraction changes require the full integration gate", ["apps/web/src/server/reference-extraction/x.ts"], { integration: true }],
    ["integration test scripts require integration", ["scripts/trial/romantic-contact/driver.int.test.ts"], { integration: true }],
    ["the classifier's own source requires integration", ["scripts/ci-classify.mjs"], { integration: true }],
    ["the integration results verifier script requires integration", ["scripts/verify-integration-results.mjs"], { integration: true }],
    ["the integration policy script requires integration", ["scripts/integration-policy.mjs"], { integration: true }],
    ["ordinary component source requires integration but not docker", ["apps/web/src/components/foo.tsx"], { integration: true, docker: false }],
    ["chat contracts require integration", ["apps/web/src/contracts/chat/x.ts"], { integration: true }],
    ["an unrecognized path fails closed to code and integration", ["some/unknown/path.xyz"], { code: true, integration: true }],
    ["a preflight hook change requires integration", [".codex/hooks/preflight.py"], { integration: true }],
    ["engine/simulation source requires both integration and the narrow engine gate", ["apps/web/src/server/engine/simulation/space-store.ts"], { integration: true, engine: true }],
    ["simulation-core package source runs the narrow engine gate", ["packages/simulation-core/src/lib/x.ts"], { engine: true }],
    ["authoring source requires integration", ["apps/web/src/server/authoring/library-relationships.ts"], { integration: true }],
    ["a deleted path still counts as code", ["apps/web/src/server/auth/removed.ts"], { integration: true }],
    ["a rename out of code into docs (--no-renames reports both sides)", ["apps/web/src/server/auth/x.ts", "docs/x.md"], { docs: true, code: true, integration: true, docs_only: false }],
    ["a test file under docs/ is code, not documentation", ["docs/foo.test.ts"], { code: true, integration: true, docs_only: false }],
    ["a script under docs/ is code, not documentation", ["docs/tools/check.mjs"], { code: true, docs_only: false }],
    ["a yaml document under docs/ is documentation-only", ["docs/openapi/chats.yaml"], { docs_only: true, integration: false }],
    ["documentation-only changes stay zero-install", ["docs/testing.md"], { docs_only: true, code: false, integration: false, build: false, docker: false }],
    ["a root README is documentation-only", ["README.md"], { docs_only: true, integration: false }],
    ["package README is docs-only and does not request builds", ["packages/contracts/README.md"], { docs_only: true, build: false, docker: false }],
    ["a package README does not select builds in a mixed PR", ["packages/contracts/README.md", "some/unknown/path.xyz"], { docs: true, code: true, integration: true, build: false, docker: false }],
    ["test-only package changes still receive the existing build coverage", ["packages/contracts/src/rules.test.ts"], { code: true, integration: true, build: true, docker: false }],
    ["PostCSS configuration is a standalone and container build input", ["apps/web/postcss.config.mjs"], { code: true, integration: true, build: true, docker: true }],
    ["Next configuration is a standalone and container build input", ["apps/web/next.config.ts"], { build: true, docker: true }],
    ["shared TypeScript build config selects both builds", ["tsconfig.base.json"], { build: true, docker: true }],
    ["pnpm hooks are shared build inputs", [".pnpmfile.cjs"], { build: true, docker: true }],
    ["frozen Markdown rubric is part of an executable evaluation fixture", ["apps/web/src/server/engine/activity-fixtures/d530/rubric.md"], { docs: false, code: true, integration: true, engine: true, build: true }],
    ["a frozen fixture README is also checked because it is in SHA256SUMS", ["apps/web/src/server/engine/activity-fixtures/d530/README.md"], { docs_only: false, code: true, integration: true }],
    ["Markdown serving as a new application input is not assumed to be docs", ["apps/web/src/content/model-instructions.md"], { docs_only: false, code: true, integration: true, build: true }],
    ["test-shaped Markdown inside docs does not use the fast path", ["docs/tools/release.test.md"], { docs_only: false, code: true, integration: true }],
    ["an issue template is documentation-only", [".github/ISSUE_TEMPLATE/bug.yml"], { docs_only: true }],
  ])("%s", (_name, files, expected) => {
    expect(classifyChanges({ files, eventName: "pull_request" })).toMatchObject(expected);
  });

  it("runs every expensive gate when the workflow itself changes", () => {
    expect(classifyChanges({ files: [".github/workflows/ci.yml"], eventName: "pull_request" })).toMatchObject({
      code: true,
      integration: true,
      engine: true,
      build: true,
      docker: true,
    });
  });

  it.each([".dockerignore", "scripts/db-migrate.ts", "drizzle/0000_baseline.sql", "apps/web/public/icon.svg"])(
    "validates Docker packaging when %s changes",
    (file) => {
      expect(classifyChanges({ files: [file], eventName: "pull_request" }).docker).toBe(true);
    },
  );

  it("runs full verification if the PR diff contains no paths to classify", () => {
    expect(classifyChanges({ files: [], eventName: "pull_request" })).toEqual(
      classifyChanges({ files: [], eventName: "workflow_dispatch" }),
    );
  });

  it("forces all gates for manual verification", () => {
    expect(classifyChanges({ files: [], eventName: "workflow_dispatch" })).toMatchObject({
      docs: true,
      code: true,
      integration: true,
      engine: true,
      build: true,
      docker: true,
    });
  });

  it("preserves the safe documentation follow-up fast path", () => {
    expect(classifyChanges({
      files: ["docs/testing.md"],
      eventName: "pull_request",
      safeFollowup: true,
    })).toMatchObject({
      docs_only: true,
      docs: true,
      code: false,
      integration: false,
      engine: false,
      build: false,
      docker: false,
      safe_followup: true,
    });
  });
});

describe("isDocumentationPath", () => {
  it.each<[string, boolean]>([
    ["docs/a.md", true],
    ["docs/openapi/x.yaml", true],
    ["docs/img/p.png", true],
    ["docs/a.test.md", false],
    ["docs/fixtures/expected.md", false],
    [".github/workflows/agentic-ci.md", false],
    [".github/ISSUE_TEMPLATE/run.sh", false],
    ["apps/web/public/upload.md", false],
    ["scripts/eval/chat-diagnostic/adaptive-player.md", true],
    ["docs/a.test.ts", false],
    ["docs/a.spec.yaml", false],
    ["docs/x.mjs", false],
    ["docs/x.json", false],
    ["apps/web/README.md", true],
    ["apps/web/src/a.ts", false],
  ])("isDocumentationPath(%s) -> %s", (file, expected) => {
    expect(isDocumentationPath(file)).toBe(expected);
  });
});
