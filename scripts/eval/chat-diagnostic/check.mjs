// Dependency-free offline helper checks only. No app, database, credentials or network.
import assert from "node:assert/strict";
import { diagnosticPolicy, PROVIDERS } from "../sandbox/broker.mjs";
import { instrument, knownProbe, report, verifyPair } from "./capture.mjs";
import { requireSandbox } from "./disposable.mjs";
import { scenes } from "./scenes.mjs";

assert.equal(new Set(scenes.map(s => s.id)).size, 15);
for (const axis of ["confidence","mood","regard","preference"]) {
  const [low, high] = scenes.filter(s => s.variant?.axis === axis);
  assert.deepEqual(low.steps, high.steps);
  assert.equal(low.sheet, high.sheet);
  assert.notEqual(low.variant.value, high.variant.value);
}
for (const s of scenes) assert.ok(s.expected && s.steps.length && s.sheet.includes("32"));
const env = {
  PROBE_APPROVAL: "synthetic-only-reviewed-zdr-no-logging-capped-key",
  PROBE_MODEL: "fixture/only", PROBE_REQUESTS: "40", PROBE_CAP_MICRO: "600",
  PROBE_NARRATOR_MICRO: "50", PROBE_AGENT_MICRO: "10", PROBE_EMBED_MICRO: "1",
};
const path = "/api/v1/chat/completions";
const embed = "/api/v1/embeddings";
const origin = "https://openrouter.ai";
const payload = { model: env.PROBE_MODEL, messages: [{ role: "system", content: "Morgan" }],
  stream: true, max_tokens: 700, provider: { data_collection: "deny", zdr: true, allow_fallbacks: false } };
const bytes = p => Buffer.from(JSON.stringify(p));
for (const key of Object.keys(env)) {
  const bad = { ...env, [key]: "" };
  assert.throws(() => diagnosticPolicy(bad, Number(bad.PROBE_REQUESTS)));
}
assert.throws(() => diagnosticPolicy(env,101));
assert.equal(PROVIDERS.openrouter.routes.some(r => r.path.test(embed)),false);
const grant = diagnosticPolicy({ ...env, PROBE_CAP_MICRO: "99" }, 2);
for (const change of [{model:"other/m"}, {max_tokens:1025}, {provider:{}}, {plugins:[{}]}, {messages:["x".repeat(65537)]}]) {
  assert.throws(() => grant(path,bytes({ ...payload, ...change })));
}
assert.throws(() => grant(embed,bytes(payload)));
assert.equal(grant(path,bytes(payload)),50);
assert.throws(() => grant(path,bytes(payload)));
const single = diagnosticPolicy(env,1);
single(path,bytes(payload));
assert.throws(() => single(path,bytes(payload)));
if (!process.env.VESPER_EVAL_SANDBOX) assert.throws(requireSandbox);
else requireSandbox();

const tea = scenes[0];
const rows = [];
let arm;
const capture = instrument(env, async (_url, init) => {
  const body = JSON.parse(init.body);
  assert.equal(body.provider.zdr,true);
  const response = { choices:[{ delta:{ content:"fixture" }, finish_reason:"stop" }],
    usage: { prompt_tokens:10, completion_tokens:1, cost:0.000001 } };
  return new Response(body.stream ? "data: " + JSON.stringify(response) + "\n\ndata: [DONE]\n" : JSON.stringify(response));
}, row => rows.push({ id: tea.id, arm, ...row }));
const hooks = capture.hooks;
for (arm of ["control","vesper"]) {
  for (const [index,step] of tea.steps.entries()) {
    hooks.start(index,step.input ?? "");
    if (step.input) {
      const body = { ...payload, messages: [...payload.messages, { role:"user", content:step.input }] };
      const post = async (route,data) => {
        const response = await capture.wrapped(origin+route, { method:"POST", body:JSON.stringify(data),
          headers:{ authorization:"must-never-appear" } });
        await response.text();
      };
      if (arm === "vesper") await post(embed,{ model:"openai/text-embedding-3-small", input:[step.input] });
      await post(path, body);
      hooks.delta("fix");
      hooks.delta("ture");
      if (arm === "vesper") await post(path,{ ...body, model:"deepseek/deepseek-v4.1-flash", stream:false });
    }
    hooks.ready();
    await hooks.end({ accepted:step.input ? "fixture" : "" });
  }
}
verifyPair(tea,rows);
const drift = structuredClone(rows);
drift[0].calls[0].body.temperature = 0;
assert.throws(() => verifyPair(tea,drift));
arm = "known";
await knownProbe(capture,tea,rows.at(-1).calls.find(c => c.kind === "narrator").body);
assert.equal(rows.filter(r => JSON.stringify(r).includes(tea.known)).length,1);
assert.ok(rows.at(-1).calls[0].body.messages[0].content.includes(tea.known));
const result = report(rows);
assert.equal(result.calls,17);
assert.ok(result.timeline.some(t => t.issues.includes("missing persisted state")));
assert.ok(result.timeline.some(t => t.issues.includes("check missing or skipped extraction/pulse")));
const badDelay = structuredClone(rows.filter(r => r.arm !== "known"));
badDelay.at(-1).calls.find(c => c.kind === "narrator").body.messages.unshift({role:"user",content:tea.steps[0].input});
assert.throws(() => verifyPair(tea,badDelay), /Delay failed/);
const missing = [];
const partial = instrument(env,async () => { throw Error("synthetic transport failure"); },r => missing.push(r));
partial.hooks.start(0,"fixture");
await assert.rejects(partial.wrapped(origin+path,{method:"POST",body:bytes(payload)}));
await partial.hooks.flushIncomplete();
assert.equal(missing[0].calls[0].error,"transport");
assert.equal(missing[0].evidence.incomplete,true);
assert.equal(result.totals.inputTokens.reported,170);
assert.equal(result.blind.length,2);
assert.doesNotMatch(JSON.stringify(result.blind),/control|vesper|known|calls|model/);
assert.doesNotMatch(JSON.stringify(rows),/must-never-appear/);
assert.ok(rows[0].readyMs >= rows[0].lastMs && rows[0].lastMs >= rows[0].firstMs);
assert.equal(rows[0].calls[0].output,"fixture");
hooks.start(0,"");
hooks.failNext();
assert.equal((await capture.wrapped(origin+path,{method:"POST",body:bytes(payload)})).status,400);
await hooks.end({});
assert.ok(rows.at(-1).injectedFailure && !rows.at(-1).calls.length);
hooks.start(0,"");
await assert.rejects(capture.wrapped("https://example.invalid/"));
console.log("Offline checks passed. 15 scenarios, 4 matched pairs, synthetic wire capture and blinded report, known-fact isolation, fault injection, privacy, model, cap and database guards. No gameplay measured.");
