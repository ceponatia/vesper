// Directory-only protocol tests with synthetic data. No application or service.
import assert from "node:assert/strict";
import { lstatSync, mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { adaptiveMaxInputBytes, adaptiveMaxTurns, createAdaptiveTransport, submitAdaptiveTurn } from "./adaptive-input.mjs";

const root = mkdtempSync(join(tmpdir(), "adaptive-input-fixture-"));
let serial = 0;
const privateOut = () => {
  const out = join(root, String(serial++));
  mkdirSync(out, { mode: 0o700 });
  return out;
};
const head = ({ nonce, turn }) => `adaptive-turn-${nonce}-${turn}-`;
const reply = index => ({ id: "synthetic-" + index, content: "First\nSecond\u001b[0m\u202emodel text" });
const transport = (onRequest, options = {}) => {
  const out = privateOut();
  const requests = [];
  const driver = createAdaptiveTransport({
    out, arm: "vesper", timeoutMs: 50, pollMs: 1, ...options,
    print: line => {
      const request = JSON.parse(line);
      requests.push(request);
      onRequest?.(out, request);
    },
  });
  return { out, driver, requests };
};
const send = (out, request, text = "Hello there!") => submitAdaptiveTurn(out, { ...request, kind: "send", text });
const finish = (out, request) => submitAdaptiveTurn(out, { ...request, kind: "finish" });
const abort = (out, request) => submitAdaptiveTurn(out, { ...request, kind: "abort" });

try {
  // A full-size multi-chunk UTF-8 turn containing punctuation remains EXACTLY
  // the original plain text; the generated paths consist only of restricted ASCII.
  const input = "  \n" + "é".repeat(490) + " $(echo hi)\t\n ";
  assert.ok(Buffer.byteLength(input) <= adaptiveMaxInputBytes);
  const complete = transport((out, request) => {
    assert.match(request.nonce, /^[0-9a-f]{24}$/);
    assert.equal(request.arm, "vesper");
    if (request.turn === 0) send(out, request, input); else finish(out, request);
  });
  assert.deepEqual(await complete.driver.next(), { kind: "send", text: input, turn: 0, nonce: complete.requests[0].nonce });
  assert.deepEqual(readdirSync(complete.out), []);
  assert.deepEqual(await complete.driver.next({ acceptedReply: reply(0) }), {
    kind: "finish", turn: 1, nonce: complete.requests[1].nonce,
  });
  assert.equal(complete.requests[0].reply, null);
  assert.match(complete.requests[1].reply, /First Second /);
  assert.ok(!/[\u001b\u202e]/u.test(complete.requests[1].reply));
  assert.notEqual(complete.requests[0].nonce, complete.requests[1].nonce);
  assert.deepEqual(readdirSync(complete.out), []);
  await assert.rejects(complete.driver.next({ acceptedReply: reply(1) }), /stopped|capped/);

  // Cap includes first send as turn zero; reject a seventh even if the operator
  // supplies a plausible previous response.
  const capped = transport(send);
  for (let i = 0; i < adaptiveMaxTurns; i++) {
    const result = await capped.driver.next(i ? { acceptedReply: reply(i - 1) } : undefined);
    assert.equal(result.turn, i);
  }
  await assert.rejects(capped.driver.next({ acceptedReply: reply(6) }), /capped/);
  assert.equal(capped.requests.length, adaptiveMaxTurns);

  const badPrior = transport(send);
  await badPrior.driver.next();
  await assert.rejects(badPrior.driver.next(), /prior accepted reply/);
  const repeated = transport(send);
  await repeated.driver.next();
  await repeated.driver.next({ acceptedReply: reply(0) });
  await assert.rejects(repeated.driver.next({ acceptedReply: reply(0) }), /repeated prior/);

  const earlyFinish = transport(finish);
  await assert.rejects(earlyFinish.driver.next(), /Cannot finish/);
  await assert.rejects(transport(abort).driver.next(), /aborted/);
  await assert.rejects(transport().driver.next(), /timed out/);

  // Partial submission never becomes a turn; do not delete partial evidence.
  const partial = transport((out, request) => mkdirSync(join(out, head(request) + "part-0-aGk")));
  await assert.rejects(partial.driver.next(), /timed out/);
  assert.equal(readdirSync(partial.out).length, 1);

  // Stale nonce, extra marker, duplicate chunk index, missing chunk, malformed
  // encoding, noncanonical base64url, invalid UTF-8 all stop before dispatch.
  const invalidSigns = [
    (out, r) => mkdirSync(join(out, `adaptive-turn-${"0".repeat(24)}-${r.turn}-abort`)),
    (out, r) => { send(out, r); mkdirSync(join(out, head(r) + "finish")); },
    (out, r) => { send(out, r); mkdirSync(join(out, head(r) + "part-0-different")); },
    (out, r) => mkdirSync(join(out, head(r) + "commit-1")),
    (out, r) => mkdirSync(join(out, head(r) + "part-0-A=")),
    (out, r) => { mkdirSync(join(out, head(r) + "part-0-AB")); mkdirSync(join(out, head(r) + "commit-1")); },
    (out, r) => { mkdirSync(join(out, head(r) + "part-0-_w")); mkdirSync(join(out, head(r) + "commit-1")); },
    (out, r) => mkdirSync(join(out, head(r) + "part-99-aGk")),
    (out, r) => mkdirSync(join(out, head(r) + "part-0-" + "a".repeat(161))),
    (out, r) => mkdirSync(join(out, head(r) + "commit-9999")),
    (out, r) => writeFileSync(join(out, head(r) + "finish"), "not a directory"),
  ];
  for (const makeInvalid of invalidSigns) {
    const broken = transport(makeInvalid);
    await assert.rejects(broken.driver.next(), Error);
    assert.ok(readdirSync(broken.out).length > 0);
    await assert.rejects(broken.driver.next(), /stopped/);
  }

  // Never read or recursively remove a linked or nonempty directory.
  const unrelated = privateOut();
  const marker = join(unrelated, "do-not-touch");
  writeFileSync(marker, "fixture");
  const link = transport((out, r) => symlinkSync(unrelated, join(out, head(r) + "finish"), "dir"));
  await assert.rejects(link.driver.next(), /Invalid adaptive/);
  assert.ok(lstatSync(marker).isFile());
  assert.ok(lstatSync(join(link.out, readdirSync(link.out)[0])).isSymbolicLink());
  const nonempty = transport((out, r) => {
    const dir = join(out, head(r) + "abort");
    mkdirSync(dir);
    writeFileSync(join(dir, "unrelated"), "fixture");
  });
  await assert.rejects(nonempty.driver.next(), /Invalid adaptive/);
  assert.ok(lstatSync(join(nonempty.out, readdirSync(nonempty.out)[0], "unrelated")).isFile());

  const out = privateOut();
  const nonce = "ab".repeat(12);
  for (const value of ["", " ", "x".repeat(adaptiveMaxInputBytes + 1), "a\r", "a\u001b", "a\u202e", "a\ud800"]) {
    assert.throws(() => submitAdaptiveTurn(out, { nonce, turn: 0, kind: "send", text: value }), /plain text/);
  }
  assert.throws(() => submitAdaptiveTurn(out, { nonce: "../escape", turn: 0, kind: "send", text: "x" }), /Invalid adaptive/);
  assert.throws(() => submitAdaptiveTurn(out, { nonce, turn: 6, kind: "send", text: "x" }), /Invalid adaptive/);
  assert.throws(() => submitAdaptiveTurn(out, { nonce, turn: 0, kind: "finish", text: "x" }), /Invalid adaptive/);
  assert.deepEqual(readdirSync(out), []);
  const collision = join(out, `adaptive-turn-${nonce}-0-part-0-eA`);
  symlinkSync(unrelated, collision, "dir");
  assert.throws(() => submitAdaptiveTurn(out, { nonce, turn: 0, kind: "send", text: "x" }), /publication failed/);
  assert.ok(lstatSync(collision).isSymbolicLink());
  assert.ok(lstatSync(marker).isFile());
  const alias = join(root, "alias");
  symlinkSync(out, alias, "dir");
  assert.throws(() => createAdaptiveTransport({ out: alias, arm: "vesper" }), /Invalid adaptive/);
  assert.throws(() => submitAdaptiveTurn(alias, { nonce, turn: 0, kind: "abort" }), /Invalid adaptive/);
  assert.throws(() => createAdaptiveTransport({ out, arm: "vesper", maxTurns: 7 }), /Invalid adaptive/);
  const publiclyReadable = join(root, "public");
  mkdirSync(publiclyReadable, { mode: 0o755 });
  assert.throws(() => createAdaptiveTransport({ out: publiclyReadable, arm: "vesper" }), /private output/);

  // Only one unresolved next call; concurrent misuse stops both.
  const concurrent = transport();
  const pending = concurrent.driver.next();
  await assert.rejects(concurrent.driver.next(), /outstanding/);
  await assert.rejects(pending, /stopped/);

  console.log("Adaptive turn transport: offline fixtures passed.");
} finally {
  rmSync(root, { recursive: true, force: true });
}
