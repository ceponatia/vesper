// Synthetic operator input only. No browser, provider or application calls.
import assert from "node:assert/strict";
import { choices, models, scene } from "./benchmark.mjs";
import { guide } from "./guide.mjs";

const id = i => "m" + String(i).padStart(23, "0");
const arm = (i, branch) => [id(i), ...scene.steps.flatMap((step, index) =>
  [...(step.branch ? [branch] : []), "Private fixture", `line ${index}`, "/end"])];
const prompts = [];
const files = {};
const run = lines => guide(lines.values(), line => prompts.push(line), (name, data) => {
  files[name] = structuredClone(data);
});

await assert.rejects(run([""]), /chat ID/);
await assert.rejects(run([id(1), "/end"]), /Empty reply/);
await assert.rejects(run(arm(1, "constructor")), /Unknown branch/);
await assert.rejects(run([...arm(1, "started"), id(1)]), /chat ID/);
await assert.rejects(run([...arm(1, "started"), id(2), "/abort"]), /Stopped/);
assert.equal(files["transcript.json"].complete, false);
assert.equal(files["transcript.json"].runs[0].dialogue.length, scene.steps.length);
assert.equal(files["review.json"], undefined);

await run(Object.keys(choices).flatMap((key, i) => arm(i, key)));
assert.equal(files["transcript.json"].complete, true);
assert.equal(prompts.some(line => line.includes("Private fixture")), false);
const { source, blind } = files["review.json"];
assert.match(source, /Unverified manual/);
assert.deepEqual(new Set(Object.values(files["key.json"].key)), new Set(models));
assert.deepEqual(new Set(blind.map(r => r.dialogue[2].player)), new Set(Object.values(choices)));
for (const { ref, dialogue } of blind) {
  assert.equal(dialogue[0].reply, "Private fixture\nline 0");
  const original = files["transcript.json"].runs.find(r => r.model === files["key.json"].key[ref]);
  assert.deepEqual(dialogue, original.dialogue);
  assert.ok(!JSON.stringify(blind).includes(original.chatId));
}
