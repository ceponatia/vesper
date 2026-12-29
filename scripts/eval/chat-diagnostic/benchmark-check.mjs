// Synthetic records only. Missing agents should survive as inconclusive evidence.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { blindReview, choices, instruction, models, scene } from "./benchmark.mjs";
import { chooseLine } from "./benchmark-run.mjs";
import { compare } from "./compare.mjs";
import "./guide-check.mjs";

mkdirSync("eval-images", { recursive: true });
const out = mkdtempSync("eval-images/branch-check-");
try {
  const prior = { id: "second", content: "Sure.\u001b[2J" };
  await assert.rejects(chooseLine(out, undefined), /Missing/);
  await assert.rejects(chooseLine(out, prior, () => {}, 0), /timed out/);
  for (const option of [...Object.keys(choices), "abort", "other", "multiple"]) {
    const dir = join(out, option);
    mkdirSync(dir);
    const pick = chooseLine(dir, prior, line => {
      assert.ok(!JSON.parse(line).reply.includes("\u001b"));
      const { prefix } = JSON.parse(line);
      if (option === "multiple") mkdirSync(join(dir, prefix + "started"));
      mkdirSync(join(dir, prefix + (option === "multiple" ? "declined" : option)));
    });
    if (Object.hasOwn(choices, option)) assert.equal(await pick, choices[option]);
    else await assert.rejects(pick, /Aborted/);
  }
} finally {
  rmSync(out, { recursive: true });
}

const revision = "a".repeat(40);
function fixture(model, index) {
  const pin = { model, provider: "mock", revision: model + "-1" };
  const messages = [{ role: "system", content: scene.sheet + "\n" + instruction }];
  const rows = scene.steps.map((step, i) => {
    const input = step.input ?? Object.values(choices)[index];
    const visible = "Synthetic reply " + i;
    messages.push({ role: "user", content: input });
    const body = { model, stream: true, messages: [...messages] };
    messages.push({ role: "assistant", content: visible });
    const narratorRun = { lane: "legacy_chat", promptSource: "production", modelId: model, finishReason: "stop" };
    return {
      id: scene.id, operation: "send", arm: "vesper", index: i, input, visible,
      evidence: { accepted: visible, records: {
        participants: [{ characterId: "m-" + index, memoryGroupId: "g-" + index }],
        states: [{ chatId: "chat-" + index, characterId: "m-" + index }],
      }, reply: { id: String(i), chatId: "chat-" + index,
        content: visible, meta: { traceId: "trace" + i, narratorRun } } },
      calls: [{ kind: "narrator", finish: "stop", provider: pin.provider, reportedModel: pin.revision, pin, body, reservedMicro: 1 }],
    };
  });
  return {
    plan: { revision, model, cases: [scene], plan: { choices }, routes: [{ role: "narrator", pin }],
      maxRequests: 40, capMicro: 100 },
    analysis: { complete: true }, rows,
    manifest: { sandboxStarted: true, exitCode: 0, outputRemoved: [], maxRequests: 40,
      providers: ["chat-diagnostic"], target: { commit: revision, registeredWorktree: true, dirtyEntries: 0 },
      launcher: { commit: revision, modified: false },
      broker: { forwarded: rows.length, upstreamErrors: 0, refused: { body: 0 } } },
  };
}
const runs = models.map(fixture);
const result = compare(runs);
assert.equal(result.blind.length, 4);
assert.doesNotMatch(JSON.stringify(result.blind), /model|chatId|trace|provider|revision|usd/);
assert.equal(result.analysis.branchVariation, true);
assert.ok(result.analysis.runs.every(r => r.evidenceStatus === "inconclusive" && r.totals.usd.reported === null));
assert.throws(() => blindReview([...runs.slice(1), runs[1]]), /exactly once/);
assert.throws(() => compare(runs.slice(1)), /exactly once/);
for (const corrupt of [
  r => r.analysis.complete = false,
  r => r.manifest.broker.forwarded++,
  r => r.plan.revision = "b".repeat(40),
  r => r.rows[2].input = "a different line",
  r => r.rows[3].evidence.records.states = [],
  r => r.rows.forEach(row => row.evidence.records.participants[0].memoryGroupId = "g-0"),
  r => r.rows[1].visible = "not saved",
  r => r.rows[4].evidence.reply.meta.narratorRun.modelId = models[0],
  r => r.rows[4].calls[0].body.messages.splice(2, 1),
  r => r.rows[4].calls[0].body.messages.pop(),
  r => r.rows[3].calls[0].body.messages.shift(),
  r => r.rows[2].calls[0].body.messages[0].content = instruction,
  r => r.rows[1].calls[0].finish = "length",
  r => r.rows[1].evidence.reply.meta.narratorRun.finishReason = undefined,
  r => r.rows[2].calls[0].reportedModel = null,
  r => r.rows[1].calls[0].provider = "another",
  r => r.rows.forEach(row => row.evidence.reply.chatId = "chat-0"),
]) {
  const bad = structuredClone(runs);
  corrupt(bad[1]);
  assert.throws(() => compare(bad));
}
