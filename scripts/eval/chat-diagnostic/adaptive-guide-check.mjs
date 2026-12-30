// Dependency-free synthetic input only. No application or service calls.
import assert from "node:assert/strict";
import { adaptiveGuide } from "./adaptive-guide.mjs";

const id = i => "m" + String(i).padStart(23, "0");
const turns = (count, marker) => [...Array(count)].flatMap((_, i) => [
  `Private player ${marker} ${i}`, "second line", "/end",
  `Private accepted ${marker} ${i}`, "/end",
]);
const arm = (i, count) => [id(i), ...turns(count, i), ...(count < 6 ? ["/finish"] : [])];
const execute = async lines => {
  const files = {};
  const prompts = [];
  const run = adaptiveGuide(lines.values(), message => prompts.push(message), (name, data) => {
    files[name] = structuredClone(data);
  });
  return { files, prompts, run };
};

async function rejects(lines, pattern) {
  const { run, files } = await execute(lines);
  await assert.rejects(run, pattern);
  assert.equal(files["transcript.json"].complete, false);
  assert.equal(files["review.json"], undefined);
  return files["transcript.json"];
}

await rejects([""], /chat ID/);
await rejects([id(1), "/finish"], /Too few exchanges/);
await rejects([id(1), "/end"], /Missing player text/);
await rejects([id(1), "player", "/end", "/end"], /Missing player text or reply/);
await rejects([...arm(1, 3), id(1)], /chat ID/);
const partial = await rejects([id(1), ...turns(1, "partial"), "pending", "/end", "/abort"], /Stopped/);
assert.equal(partial.runs[0].dialogue.length, 1);
assert.equal(partial.runs[0].pendingPlayer, "pending");
assert.equal(partial.runs[0].complete, false);

const { run, prompts, files } = await execute([...arm(1, 3), ...arm(2, 6)]);
await run;
assert.equal(files["transcript.json"].complete, true);
assert.equal(prompts.some(line => line.includes("Private player") || line.includes("Private accepted")), false);
assert.deepEqual(new Set(Object.values(files["key.json"].key)), new Set(["vesper", "recall-off"]));
assert.deepEqual(files["transcript.json"].runs.map(r => r.dialogue.length), [3, 6]);
assert.match(files["review.json"].source, /Unverified manual transcription/);
const blind = files["review.json"].blind;
assert.equal(blind.length, 2);
for (const { ref, dialogue, scorecard } of blind) {
  const original = files["transcript.json"].runs.find(r => r.arm === files["key.json"].key[ref]);
  assert.deepEqual(dialogue, original.dialogue);
  assert.ok(!JSON.stringify(blind).includes(original.chatId));
  assert.ok(!JSON.stringify(blind).includes(original.arm));
  assert.equal(dialogue[0].player, `Private player ${original.chatId.endsWith("1") ? 1 : 2} 0\nsecond line`);
  assert.equal(scorecard.delayedRecall, "untested");
}
assert.match(files["review.json"].next, /Stop for human review/);
console.log("Adaptive smoke guide: offline fixtures passed.");
