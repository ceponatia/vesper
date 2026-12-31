import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

// Execute the real, runner-only final gate with synthetic job outputs. This
// tests the shell's exit status, not GitHub's scheduler or branch protection.
// The guard is inline so a draft/cancelled run needs no repository checkout.
function runGate(env: Record<string, string>) {
  const workflow = readFileSync(".github/workflows/ci.yml", "utf8");
  const header = "      - name: Require every applicable gate\n";
  const step = workflow.split(header)[1];
  if (step === undefined) throw new Error("Missing final CI gate");
  const run = /^        run: \|\n((?:^ {10}[^\n]*\n|^\n)+)/m.exec(step)?.[1];
  if (run === undefined) throw new Error("Missing final CI Bash script");
  const script = run.replace(/^ {10}/gm, "");
  return spawnSync("bash", ["-c", script], { encoding: "utf8", env: { PATH: process.env.PATH, ...env } });
}

const codeGates = {
  LINT_RESULT: "success",
  STATIC_RESULT: "success",
  UNIT_APP_RESULT: "success",
  UNIT_PACKAGES_RESULT: "success",
  INTEGRATION_RESULT: "success",
  EVIDENCE_RESULT: "success",
  BUILD_RESULT: "success",
  DOCKER_RESULT: "success",
};

const allGreen = {
  ...codeGates,
  CHANGES_RESULT: "success",
  DOCS_RESULT: "success",
  RUN_CANCELLED: "false",
  DRAFT_PR: "false",
  DOCS: "true",
  CODE: "true",
  INTEGRATION: "true",
  ENGINE: "true",
  BUILD: "true",
  DOCKER: "true",
  DOCS_ONLY: "false",
  SAFE_FOLLOWUP: "false",
};

const docsOnly = {
  ...allGreen,
  ...Object.fromEntries(Object.keys(codeGates).map((key) => [key, "skipped"])),
  CODE: "false",
  INTEGRATION: "false",
  ENGINE: "false",
  BUILD: "false",
  DOCKER: "false",
  DOCS_ONLY: "true",
};

describe("CI final gate", () => {
  it("reads cancellation in an allowed workflow expression context", () => {
    const workflow = readFileSync(".github/workflows/ci.yml", "utf8");
    // GitHub status-check functions are available in if expressions, not env.
    // Outside if, Actions documents the job.status context instead.
    expect(workflow).toContain("RUN_CANCELLED: ${{ job.status == 'cancelled' }}");
  });

  it("accepts both fully verified changes and a verified docs-only change", () => {
    expect(runGate(allGreen).status).toBe(0);
    expect(runGate(docsOnly).status).toBe(0);
  });

  it.each<[string, Record<string, string>, string]>([
    ["a draft run even when borrowing otherwise green inputs", { DRAFT_PR: "true" }, "Mark the PR ready"],
    ["a cancelled run even if its jobs passed", { RUN_CANCELLED: "true" }, "cancelled or superseded"],
    ["a cancelled integration shard", { INTEGRATION_RESULT: "cancelled" }, "cancelled or superseded"],
    ["lint failing while parallel builds pass", { LINT_RESULT: "failure" }, "gate 'lint'"],
    ["typecheck/static failing while parallel builds pass", { STATIC_RESULT: "failure" }, "gate 'static checks'"],
    ["a failed integration shard", { INTEGRATION_RESULT: "failure" }, "gate 'integration'"],
    ["a failed evidence reconciliation", { EVIDENCE_RESULT: "failure" }, "gate 'integration evidence'"],
    ["missing reconciliation of applicable integration evidence", { EVIDENCE_RESULT: "skipped" }, "gate 'integration evidence'"],
    ["an unexecuted applicable Docker build", { DOCKER_RESULT: "skipped" }, "gate 'Docker packaging build'"],
    ["missing applicability output", { BUILD: "" }, "valid BUILD value"],
    ["a code-only change that skipped applicable docs checks", { DOCS: "false", DOCS_RESULT: "skipped" }, "gate 'documentation checks'"],
  ])("rejects %s", (_name, overrides, diagnostic) => {
    const verdict = runGate({ ...allGreen, ...overrides });
    expect(verdict.status).toBe(1);
    expect(verdict.stdout).toContain(diagnostic);
  });
});
