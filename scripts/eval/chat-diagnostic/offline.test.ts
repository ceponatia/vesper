import { execFileSync } from "node:child_process";
import { expect, it } from "vitest";

it("runs the offline Chat diagnostic fixtures and guard checks without provider or database credentials", () => {
  const output = execFileSync(process.execPath, ["scripts/eval/chat-diagnostic/check.mjs"], {
    encoding: "utf8",
    env: { AI_FAKE: "1" },
    timeout: 4_000,
  });
  expect(output).toContain("Offline checks passed");
});

it("preserves adaptive smoke transcripts and separates blind review from arm identities", () => {
  const output = execFileSync(process.execPath, ["scripts/eval/chat-diagnostic/adaptive-guide-check.mjs"], {
    encoding: "utf8",
    env: { AI_FAKE: "1" },
    timeout: 4_000,
  });
  expect(output).toContain("Adaptive smoke guide: offline fixtures passed.");
});

it("accepts only bounded adaptive turn signals and stops on malformed or conflicting input", () => {
  const output = execFileSync(process.execPath, ["scripts/eval/chat-diagnostic/adaptive-input-check.mjs"], {
    encoding: "utf8",
    env: { AI_FAKE: "1" },
    timeout: 4_000,
  });
  expect(output).toContain("Adaptive turn transport: offline fixtures passed.");
});
