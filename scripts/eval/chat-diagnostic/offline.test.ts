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
