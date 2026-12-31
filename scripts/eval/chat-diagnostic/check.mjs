// Dependency-free offline helper checks only. No app, database, credentials or network.
import assert from "node:assert/strict";
import { admitForwardedRequest, diagnosticBudget, diagnosticPolicy, diagnosticRoutes, pilotTokenAllowance, PROVIDERS, startBroker, requireApprovedDiagnostic } from "../sandbox/broker.mjs";
import { instrument, knownProbe, report, verifyPair, verifyRecallPair, verifyAdaptivePair, verifyAdaptiveTurn } from "./capture.mjs";
import { requireSandbox } from "./disposable.mjs";
import { scenes } from "./scenes.mjs";
import { instruction, scene as benchmark } from "./benchmark.mjs";
import "./benchmark-check.mjs";

assert.equal(new Set(scenes.map(s => s.id)).size, 15);
for (const axis of ["confidence","mood","regard","preference"]) {
  const [low, high] = scenes.filter(s => s.variant?.axis === axis);
  assert.deepEqual(low.steps, high.steps);
  assert.equal(low.sheet, high.sheet);
  assert.notEqual(low.variant.value, high.variant.value);
}
for (const s of scenes) assert.ok(s.expected && s.steps.length && s.sheet.includes("32"));
const pin = (model, role) => JSON.stringify({
  model, revision: model + "-v1", endpoint: "mock/" + role + "/test", provider: "Mock " + role,
  uniqueEndpoint: true, safetyRetention: false,
});
const env = {
  PROBE_NARRATOR_ROUTE: pin("fixture/only","narrator"),
  PROBE_AGENT_ROUTE: pin("deepseek/deepseek-v4.1-flash","agent"),
  PROBE_EMBEDDING_ROUTE: pin("openai/text-embedding-3-small","embedding"),
  PROBE_APPROVAL: "synthetic-only-reviewed-zdr-no-logging-capped-key",
  PROBE_MODEL: "fixture/only", PROBE_REQUESTS: "40", PROBE_CAP_MICRO: "600",
  PROBE_NARRATOR_MICRO: "50", PROBE_AGENT_MICRO: "10", PROBE_EMBED_MICRO: "1",
};
const path = "/api/v1/chat/completions";
const embed = "/api/v1/embeddings";
const origin = "https://openrouter.ai";
const payload = { model: env.PROBE_MODEL, messages: [{ role: "system", content: "Morgan" }],
  stream: true, max_tokens: 700, service_tier: "default", provider: {
    only:["mock/narrator/test"], order:["mock/narrator/test"], require_parameters:true,
    data_collection: "deny", zdr: true, allow_fallbacks: false,
  } };
const bytes = p => Buffer.from(JSON.stringify(p));
for (const key of Object.keys(env)) {
  const bad = { ...env, [key]: "" };
  assert.throws(() => diagnosticPolicy(bad, Number(bad.PROBE_REQUESTS)));
}
assert.throws(() => diagnosticPolicy(env,101));
assert.throws(() => requireApprovedDiagnostic(env), /No reviewed/);
await assert.rejects(startBroker({ grants:new Map([["chat-diagnostic","synthetic"]]), maxRequests:1,
  diagnosticEnv:env }), /No reviewed/);
for (const change of [{provider:""}, {revision:""}, {model:"other/m"}, {endpoint:"mock"},
  {endpoint:"mock/*"}, {safetyRetention:true}, {uniqueEndpoint:false}]) {
  assert.throws(() => diagnosticPolicy({ ...env,
    PROBE_NARRATOR_ROUTE: JSON.stringify({ ...JSON.parse(env.PROBE_NARRATOR_ROUTE), ...change }),
  },1));
}
assert.equal(PROVIDERS.openrouter.routes.some(r => r.path.test(embed)),false);
const grant = diagnosticPolicy({ ...env, PROBE_CAP_MICRO: "99" }, 2);
for (const change of [{model:"other/m"}, {max_tokens:1025}, {provider:{}}, {plugins:[{}]}, {messages:["x".repeat(65537)]}]) {
  assert.throws(() => grant(path,bytes({ ...payload, ...change })));
}
for (const change of [{only:["mock/agent/test"]}, {order:[]}, {allow_fallbacks:true}, {zdr:false},
  {data_collection:"allow"}, {require_parameters:false}, {sort:"price"}, {only:["mock/narrator/test","mock"]}]) {
  assert.throws(() => grant(path,bytes({ ...payload, provider:{...payload.provider,...change} })));
}
assert.throws(() => grant(path,bytes({ ...payload, service_tier:"priority" })));
assert.throws(() => grant(embed,bytes(payload)));
assert.equal(grant(path,bytes(payload)),50);
assert.throws(() => grant(path,bytes(payload)));
const single = diagnosticPolicy(env,1);
single(path,bytes(payload));
assert.throws(() => single(path,bytes(payload)));
if (!process.env.VESPER_EVAL_SANDBOX) assert.throws(requireSandbox);
else requireSandbox();

// A DeepSeek benchmark uses one approved leaf for both kinds of chat calls.
// The streaming bit selects the wire limits but cannot reduce the reservation.
const shared = {
  ...env, PROBE_MODEL: JSON.parse(env.PROBE_AGENT_ROUTE).model, PROBE_NARRATOR_ROUTE: env.PROBE_AGENT_ROUTE,
  PROBE_SCENE: "benchmark", PROBE_KNOWN: "no",
};
assert.throws(() => requireApprovedDiagnostic(shared), /No reviewed/);
for (const override of [{ PROBE_SCENE: "tea" }, { PROBE_KNOWN: "yes" }, { PROBE_KNOWN: undefined },
  { PROBE_NARRATOR_ROUTE: pin(shared.PROBE_MODEL, "other") }]) {
  assert.throws(() => diagnosticPolicy({ ...shared, ...override }, 3), /same benchmark pin/);
}
const sharedBody = { ...payload, model: shared.PROBE_MODEL, max_tokens: 600,
  provider: { ...payload.provider, only: ["mock/agent/test"], order: ["mock/agent/test"] } };
const reserveShared = diagnosticPolicy({ ...shared, PROBE_CAP_MICRO: "100" }, 3);
for (const change of [{ stream: "true" }, { stream: null }, { stream: false, stream_options: {} },
  { stream: false, max_tokens: 601 }, { stream: undefined, messages: ["x".repeat(32769)] },
  { max_tokens: 1025 }, { input: ["mixed"] }, { provider: payload.provider }]) {
  assert.throws(() => reserveShared(path, bytes({ ...sharedBody, ...change })), /Unapproved/);
}
assert.equal(reserveShared(path, bytes(sharedBody)), 50);
assert.equal(reserveShared(path, bytes({ ...sharedBody, stream: false })), 50);
assert.throws(() => reserveShared(path, bytes(sharedBody)), /budget exhausted/);
const sharedRows = [];
const sharedProbe = instrument({ ...shared, PROBE_AGENT_MICRO: "70" }, async () => new Response(JSON.stringify({
  model: shared.PROBE_MODEL + "-v1", provider: "Mock agent", choices: [{ message: { content: "fixture" } }],
})), row => sharedRows.push(row));
sharedProbe.hooks.start(0, "fixture");
for (const stream of [true, undefined, false]) {
  await sharedProbe.wrapped(origin + path, { method: "POST", body: bytes({ ...sharedBody, stream, max_tokens: 2048 }) });
}
await sharedProbe.hooks.end({});
assert.deepEqual(sharedRows[0].calls.map(c => [c.kind, c.body.max_tokens, c.reservedMicro]),
  [["narrator", 1024, 70], ["agent", 600, 70], ["agent", 600, 70]]);

const tea = scenes[0];
const rows = [];
let arm;
const capture = instrument(env, async (_url, init) => {
  const body = JSON.parse(init.body);
  assert.equal(body.provider.zdr,true);
  const role = body.input ? "embedding" : body.model === env.PROBE_MODEL ? "narrator" : "agent";
  assert.deepEqual(body.provider.only, ["mock/" + role + "/test"]);
  const response = { model:body.model + "-v1", provider:"Mock " + role, choices:[{ delta:{ content:"fixture" }, finish_reason:"stop" }],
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
      if (arm === "vesper") await post(path,{ ...body, provider:undefined, model:"deepseek/deepseek-v4.1-flash", stream:false });
    }
    hooks.ready();
    await hooks.end({ accepted:step.input ? "fixture" : "" });
  }
}
verifyPair(tea,rows);
for (const change of [{provider:undefined}, {reportedModel:undefined}, {reportedModel:"fixture/other"}]) {
  const bad = structuredClone(rows);
  for (const row of bad.filter(r => r.index === 0)) Object.assign(row.calls.find(c => c.kind === "narrator"),change);
  assert.throws(() => verifyPair(tea,bad), /Unverified/);
}
for (const wire of [
  [{model:"fixture/only-v1"}],
  [{provider:"Mock narrator"}],
  [{model:"fixture/only",provider:"Mock narrator"}],
  [{model:"fixture/only-v1",provider:"Mock narrator",usage:{is_byok:true}}],
  [{model:"fixture/only-v1",provider:"Mock narrator",openrouter_metadata:{is_byok:true}}],
  [{provider:"Other"}, {provider:"Mock narrator",model:"fixture/only-v1"}],
  [{model:"openai/text-embedding-3-small-v1"}],
]) {
  const failed = [];
  const embedding = wire[0].model?.startsWith("openai/");
  const probe = instrument(env, async () => new Response(embedding ? JSON.stringify(wire[0]) :
    wire.map(packet => "data: " + JSON.stringify({...packet, choices:[{delta:{content:"ok"}}]})).join("\n\n")),
    row => failed.push(row));
  probe.hooks.start(0,"fixture");
  await probe.wrapped(origin + (embedding ? embed : path), {method:"POST",
    body:bytes(embedding ? {model:"openai/text-embedding-3-small",input:["fixture"]} : payload)});
  await assert.rejects(probe.hooks.end({}));
  assert.equal(failed[0].calls[0].attribution,"unverified");
  assert.equal(report(failed,true).evidenceStatus,"inconclusive");
  assert.throws(() => probe.hooks.start(1,"fixture"));
}
const drift = structuredClone(rows);
drift[0].calls[0].body.temperature = 0;
assert.throws(() => verifyPair(tea,drift));
arm = "known";
await knownProbe(capture,tea,rows.at(-1).calls.find(c => c.kind === "narrator").body);
assert.equal(rows.filter(r => JSON.stringify(r).includes(tea.known)).length,1);
assert.ok(rows.at(-1).calls[0].body.messages[0].content.includes(tea.known));
const result = report(rows,true);
assert.equal(result.evidenceStatus,"inconclusive");
assert.equal(result.privacy,"unverified by trace");
for (const reason of ["missing or degraded extraction","check retrieval trace","no delayed recall hits"]) {
  assert.ok(result.timeline.some(t => t.issues.includes(reason)));
}
assert.equal(result.calls,17);
assert.ok(result.timeline.some(t => t.issues.includes("missing persisted state")));
assert.ok(result.timeline.some(t => t.issues.includes("check missing or skipped extraction/pulse")));
const clean = structuredClone(rows.find(r => r.arm === "vesper" && r.input));
const agent = clean.calls.find(c => c.kind === "agent");
clean.calls.push(agent, agent, agent);
clean.evidence.reply = {id:"reply", meta:{traceId:"current"}};
clean.evidence.records = {
  participants:[{characterId:"morgan"}], states:[{characterId:"morgan",
    lastMemoryTrace:{episodeSummary:"tea", degraded:false, retrievedDetail:[]}}],
  retrieval:[{id:"event"}], storedEpisodes:[{source:"reply"}],
  agentRuns:["chat_memory_scribe","chat_continuity","chat_character_notes","chat_state.pulse"]
    .map(legId => ({type:"agent_run",payload:{legId,traceId:"current"}})),
};
assert.equal(report([clean],true).evidenceStatus,"requires blind review");
clean.evidence.records.agentRuns[1].payload.traceId = "stale";
assert.equal(report([clean],true).evidenceStatus,"inconclusive");
clean.operation = "regenerate";
clean.input = "";
assert.equal(report([clean],true).evidenceStatus,"inconclusive");
const badDelay = structuredClone(rows.filter(r => r.arm !== "known"));
badDelay.at(-1).calls.find(c => c.kind === "narrator").body.messages.unshift({role:"user",content:tea.steps[0].input});
assert.throws(() => verifyPair(tea,badDelay), /Delay failed/);
badDelay.at(-1).calls.find(c => c.kind === "narrator").body.messages[0] = {role:"assistant",content:"fixture"};
assert.throws(() => verifyPair(tea,badDelay), /Delay failed/);
// Prove the recall-only comparison report can distinguish a verified empty
// scope from a leaky or accidentally re-used chat. Fixtures stand in for wire
// and DB snapshots, not actual gameplay or a database mutation.
const pairRows = structuredClone(rows.filter(r => r.arm !== "known"));
const mimo = "xiaomi/mimo-v2.6-pro";
for (const row of pairRows) {
  if (row.arm === "control") row.arm = "recall-off";
  const group = "group-" + row.arm;
  const chatId = "chat-" + row.arm;
  const characterId = "character-" + row.arm;
  const messageId = row.arm + "-" + row.index;
  const factId = "fact-" + messageId;
  const episodeId = "episode-" + messageId;
  const prior = pairRows.find(r => r.arm === row.arm && r.index === row.index - 1);
  const storedFacts = [{ id: factId, text: "synthetic", status: "active", source: messageId }];
  const storedEpisodes = [{ id: episodeId, source: messageId }];
  if (row.arm === "vesper" && prior?.evidence.records) {
    storedFacts.push(...prior.evidence.records.storedFacts.map(f => ({ ...f,
      ...(row.index === 1 ? { status: "superseded", supersededBy: factId } : {}) })));
    storedEpisodes.push(...prior.evidence.records.storedEpisodes);
  }
  row.evidence.records = {
    participants:[{ characterId, memoryGroupId: group }],
    states:[{ chatId, characterId, lastMemoryTrace: { retrievedDetail: [], retrievedFacts: [], retrievedEpisodes: [] } }],
    storedFacts, storedEpisodes,
    transcript:[
      { id: "player-" + messageId, chatId, role: "user", speaker: null, traceId: messageId, content: row.input },
      { id: messageId, chatId, role: "assistant", speaker: characterId, traceId: messageId, content: row.visible },
    ],
  };
  row.evidence.reply = { chatId, id: messageId, content: row.visible,
    meta:{ traceId: messageId, narratorRun: { modelId:mimo, finishReason:"stop", lane:"legacy_chat", promptSource:"production" } } };
  if (row.arm === "recall-off") row.evidence.recallMask = {
    emptyBeforeTurn:true, group, archiveGroup:"unused-archive",
    facts:prior?.evidence.records?.storedFacts.map(f=>f.id) ?? [],
    episodes:prior?.evidence.records?.storedEpisodes.map(e=>e.id) ?? [],
  };
  const narrator = row.calls.find(c => c.kind === "narrator");
  if (narrator) Object.assign(narrator, {
    body:{...narrator.body, model:mimo}, pin:{...narrator.pin, model:mimo, revision:mimo + "-v1"},
    reportedModel:mimo + "-v1",
  });
}
verifyRecallPair(tea,pairRows);
const pairReport = report(pairRows,true);
assert.equal(pairReport.arms["recall-off"].calls,4);
assert.equal(pairReport.arms["recall-off"].allInUsd,0.000004);
assert.deepEqual(pairReport.timeline.find(t=>t.arm === "vesper" && t.step === 1).memory.factStatusChanges,
  [{id:"fact-vesper-0",from:"active",to:"superseded",supersededBy:"fact-vesper-1"}]);
assert.deepEqual(pairReport.timeline.find(t=>t.arm === "recall-off" && t.step === 1).memory.factsMissing,[]);
assert.deepEqual(pairReport.timeline.find(t=>t.arm === "recall-off" && t.step === 1).memory.masked.facts,["fact-recall-off-0"]);
for (const corrupt of [
  (r) => r.evidence.recallMask.emptyBeforeTurn = false,
  (r) => r.evidence.recallMask.facts = [],
  (r) => r.evidence.records.states[0].lastMemoryTrace.retrievedDetail = [{text:"leak"}],
  (r) => r.evidence.records.states[0].lastMemoryTrace.retrievedFacts = ["leak"],
  (r) => r.evidence.records.participants[0].memoryGroupId = "reused",
  (r) => r.evidence.records.transcript = [],
]) {
  const bad = structuredClone(pairRows);
  corrupt(bad.find(r=>r.arm === "recall-off" && r.index === 1));
  assert.throws(()=>verifyRecallPair(tea,bad));
}
const costsMissing = structuredClone(pairRows);
delete costsMissing.find(r => r.arm === "vesper").calls.find(c => c.kind === "embedding").usd;
const priced = report(costsMissing,true);
assert.equal(priced.allInUsd,null);
assert.equal(priced.arms.vesper.allInUsd,null);
assert.equal(priced.arms.vesper.byRole.embedding.totals.usd.missing,1);
assert.equal(priced.arms.vesper.byRole.embedding.allInUsd,null);
assert.equal(priced.arms.vesper.byRole.narrator.allInUsd,0.000004);
assert.equal(priced.arms["recall-off"].allInUsd,0.000004);
assert.throws(() => requireApprovedDiagnostic({...env, PROBE_SCENE:"tea-recall"}), /No reviewed/);

// Two different natural player paths can still be matched as a short
// adaptive pilot: the accepted transcript of EACH arm must actually reach MiMo.
const adaptiveScene = {id:"mimo-adaptive",sheet:benchmark.sheet,steps:[],adaptiveMaxTurns:6};
const adaptiveRows = structuredClone(pairRows.filter(r => r.index < 2));
for (const arm of ["vesper","recall-off"]) {
  const history = [{role:"system",content:adaptiveScene.sheet + "\n" + instruction}];
  for (const row of adaptiveRows.filter(r=>r.arm === arm)) {
    row.id = adaptiveScene.id;
    row.operation = "send";
    row.input = arm === "vesper" ? ["How's the tea?", "Actually, I'd prefer lemon."][row.index] :
      ["What are you up to?", "Let's try some mint tea."][row.index];
    row.visible = "Synthetic accepted response " + arm + "-" + row.index;
    const narrator = row.calls.find(c=>c.kind === "narrator");
    history.push({role:"user",content:row.input});
    narrator.body.messages = structuredClone(history);
    history.push({role:"assistant",content:row.visible});
    row.evidence.accepted = row.visible;
    row.evidence.reply.content = row.visible;
    row.evidence.records.transcript[0].content = row.input;
    row.evidence.records.transcript[1].content = row.visible;
  }
}
verifyAdaptivePair(adaptiveScene,adaptiveRows);
verifyAdaptiveTurn(adaptiveScene,adaptiveRows.filter(r=>r.arm === "recall-off").slice(0,1));
for (const corrupt of [
  r=>r.evidence.reply.meta.stopped = true,
  r=>r.visible = "different",
  r=>r.calls.find(c=>c.kind === "narrator").body.messages.pop(),
  r=>r.calls.find(c=>c.kind === "narrator").body.temperature = 0.5,
  r=>r.evidence.reply.chatId = "chat-vesper",
  r=>r.input = "x".repeat(1001),
]) {
  const bad = structuredClone(adaptiveRows);
  corrupt(bad.find(r=>r.arm === "recall-off" && r.index === 1));
  assert.throws(()=>verifyAdaptivePair(adaptiveScene,bad));
}
// Both arms must fail before another adaptive send on missing/wrong Chat
// state or a user row that only happens to share similar dialogue text.
for (const arm of ["vesper","recall-off"]) {
  for (const corrupt of [
    r=>r.evidence.records.states = [],
    r=>r.evidence.records.states[0].chatId = "another-chat",
    r=>r.evidence.records.states[0].characterId = "another-character",
    r=>r.evidence.records.transcript.shift(),
    r=>r.evidence.records.transcript[0].content = "different user line",
    r=>r.evidence.records.transcript[0].traceId = "previous-trace",
    r=>r.evidence.records.transcript[0].chatId = "another-chat",
    r=>r.evidence.records.transcript[1].traceId = "previous-trace",
    r=>r.evidence.records.transcript[1].speaker = "another-character",
  ]) {
    const bad = structuredClone(adaptiveRows.filter(r=>r.arm === arm));
    corrupt(bad[1]);
    assert.throws(()=>verifyAdaptiveTurn(adaptiveScene,bad), /persisted Chat state|persisted exchange/);
  }
}
assert.throws(()=>verifyAdaptivePair(adaptiveScene,adaptiveRows.filter(r=>r.arm === "vesper")));
assert.throws(()=>requireApprovedDiagnostic({...env,PROBE_SCENE:"mimo-adaptive"}), /No reviewed/);

// Separate D-535 pilot policy: one corrected retry, strict explicit routes,
// price filters, byte/token envelopes and bounded additive reservations with
// headroom under the $1 authorization. These are in-process fixtures only.
const pilotEnv = {
  PROBE_SCENE: "mimo-adaptive", PROBE_KNOWN: "no", PROBE_MODEL: mimo,
  PROBE_APPROVAL: "synthetic-d535-reviewed-zdr-no-logging-capped-key",
  PROBE_REQUESTS: "96",
  PROBE_NARRATOR_ROUTE: JSON.stringify({model:mimo, revision:mimo+"-20260921", provider:"DeepInfra", endpoint:"deepinfra/fp8", uniqueEndpoint:true, safetyRetention:false}),
  PROBE_AGENT_ROUTE: JSON.stringify({model:"deepseek/deepseek-v4.1-flash",revision:"deepseek/deepseek-v4.1-flash-20260910",provider:"DeepInfra",endpoint:"deepinfra/fp8",uniqueEndpoint:true,safetyRetention:false}),
  PROBE_EMBEDDING_ROUTE: JSON.stringify({model:"openai/text-embedding-3-small",revision:null,provider:"Azure",endpoint:"azure",uniqueEndpoint:true,safetyRetention:false}),
};
const pilotBudget = diagnosticBudget(pilotEnv);
assert.equal(pilotBudget.capMicro,900000);
assert.equal(pilotBudget.authorizedMaximumMicro,1000000);
assert.deepEqual(pilotBudget.roleOutputTokenCeilings,[8192,8192,0]);
// All four prior targets are consumed; no further plan is admitted.
const approvedPilotEnv = {...pilotEnv, PROBE_REVISION:"c74924f543aa9459984a5c96caf35e6b9d61bd4a", PROBE_CAP_MICRO:"900000"};
const consumedPilotEnvs = ["27d36e44f7d84ced736b470875dabe4e6b56c1cb","cebdff7c5eb5864d823999ca502affdd5ddf3417","89cc8364e45bf55b3ff4326b7877762d331a9a81"]
  .map(PROBE_REVISION=>({...approvedPilotEnv,PROBE_REVISION}));
assert.throws(()=>requireApprovedDiagnostic(approvedPilotEnv),/No reviewed/);
for (const consumed of consumedPilotEnvs) assert.throws(()=>requireApprovedDiagnostic(consumed),/No reviewed/);
assert.throws(()=>requireApprovedDiagnostic({...approvedPilotEnv,PROBE_REVISION:"980e1b7aad89908c7d4d612ab11ae20ed65deea0"}),/No reviewed/);
assert.throws(()=>requireApprovedDiagnostic(pilotEnv),/No reviewed/);
for (const override of [
  {PROBE_REVISION:"0".repeat(40)}, {PROBE_SCENE:"tea-recall"}, {PROBE_SCENE:"benchmark"},
  {PROBE_KNOWN:"yes"}, {PROBE_MODEL:"not/mimo"}, {PROBE_REQUESTS:"97"}, {PROBE_REQUESTS:"95"},
  {PROBE_CAP_MICRO:"900001"}, {PROBE_CAP_MICRO:"899999"}, {PROBE_NARRATOR_MICRO:"1"},
  {PROBE_APPROVAL:"synthetic-only-reviewed-zdr-no-logging-capped-key"},
]) assert.throws(()=>requireApprovedDiagnostic({...approvedPilotEnv,...override}));
for (const key of ["PROBE_NARRATOR_ROUTE","PROBE_AGENT_ROUTE","PROBE_EMBEDDING_ROUTE"]) {
  for (const change of [{endpoint:"other/leaf"}, {provider:"Other"}, {revision:"other/revision"}, {safetyRetention:true}]) {
    assert.throws(()=>requireApprovedDiagnostic({...approvedPilotEnv,[key]:JSON.stringify({
      ...JSON.parse(approvedPilotEnv[key]), ...change,
    })}));
  }
}
await assert.rejects(startBroker({grants:new Map([["chat-diagnostic","synthetic"]]),maxRequests:96,
  diagnosticEnv:pilotEnv}),/No reviewed/);
for (const consumed of consumedPilotEnvs) await assert.rejects(startBroker({grants:new Map([["chat-diagnostic","synthetic"]]),maxRequests:96,
  diagnosticEnv:consumed}),/No reviewed/);
await assert.rejects(startBroker({grants:new Map([["chat-diagnostic","synthetic"]]),maxRequests:97,
  diagnosticEnv:approvedPilotEnv}),/No reviewed/);
for (const override of [
  {PROBE_SCENE:"tea-recall"}, {PROBE_KNOWN:"yes"}, {PROBE_MODEL:"not/mimo"},
  {PROBE_CAP_MICRO:"900001"}, {PROBE_NARRATOR_MICRO:"1"},
  {PROBE_APPROVAL:"synthetic-only-reviewed-zdr-no-logging-capped-key"},
]) assert.throws(()=>diagnosticPolicy({...pilotEnv,...override},96));
for (const change of [
  {provider:"OpenAI"}, {endpoint:"azure/other"}, {revision:"openai/text-embedding-3-small"}, {uniqueEndpoint:false}, {safetyRetention:true},
]) assert.throws(()=>diagnosticPolicy({...pilotEnv,PROBE_EMBEDDING_ROUTE:JSON.stringify({
  ...JSON.parse(pilotEnv.PROBE_EMBEDDING_ROUTE),...change,
})},96));
assert.throws(()=>diagnosticPolicy(pilotEnv,95),/request count/);
assert.throws(()=>diagnosticPolicy({...pilotEnv,PROBE_REQUESTS:""},96),/budget/);
const pilotRoutes = diagnosticRoutes(pilotEnv);
assert.equal(pilotRoutes[2].attributionMode,"d535-embedding-alias");
assert.ok(pilotRoutes.every(r=>r.routing.zdr && r.routing.data_collection === "deny" && r.routing.allow_fallbacks === false &&
  r.routing.require_parameters && r.routing.only.length === 1 && r.routing.order[0] === r.routing.only[0]));
assert.deepEqual(pilotRoutes.map(r=>r.routing.max_price),[
  {prompt:0.387,completion:0.783,request:0},
  {prompt:0.14,completion:0.42,request:0},
  {prompt:0.02,completion:0,request:0},
]);
const pilotNarrator = {...payload,model:mimo,provider:pilotRoutes[0].routing};
const pilotEmbedding = {model:"openai/text-embedding-3-small",input:["hello"],provider:pilotRoutes[2].routing};
const allowance = pilotTokenAllowance(bytes(pilotNarrator).length,pilotNarrator.max_tokens,false);
const expectedReservation = Math.ceil((allowance.input*387000+allowance.output*783000)/1e6);
const reservePilot = diagnosticPolicy({...pilotEnv,PROBE_CAP_MICRO:String(expectedReservation)},96);
for (const change of [
  {stream:false}, {input:["extra"]}, {max_tokens:8193},
  {reasoning:{max_tokens:1024}}, {messages:[{role:"user",content:[{type:"image_url",image_url:{url:"https://example.invalid"}}]}]},
  {provider:{...pilotNarrator.provider,allow_fallbacks:true}},
  {provider:{...pilotNarrator.provider,zdr:false}},
  {provider:{...pilotNarrator.provider,max_price:{prompt:2,completion:3,request:1}}},
]) assert.throws(()=>reservePilot(path,bytes({...pilotNarrator,...change})),/Unapproved/);
for (const change of [{messages:[]},{encoding_format:"base64"},{dimensions:40000},{input:[]}]) {
  assert.throws(()=>reservePilot(embed,bytes({...pilotEmbedding,...change})),/Unapproved/);
}
assert.equal(reservePilot(path,bytes(pilotNarrator)),expectedReservation);
assert.throws(()=>reservePilot(embed,bytes(pilotEmbedding)),/budget exhausted/);
// The exact admission helper used by the trusted broker records only numeric
// reservation evidence per forwarded request; a refusal consumes no ledger row.
const reserveLedger = diagnosticPolicy({...pilotEnv,PROBE_CAP_MICRO:String(expectedReservation)},96);
const ledger = {forwarded:0,reservedMicro:0,requests:[]};
const meta = {providerName:"chat-diagnostic",method:"POST",upstreamPath:path};
assert.throws(()=>admitForwardedRequest(ledger,reserveLedger,meta,bytes({
  ...pilotNarrator,provider:{...pilotNarrator.provider,zdr:false},
})),/Unapproved/);
assert.deepEqual(ledger,{forwarded:0,reservedMicro:0,requests:[]});
const record = admitForwardedRequest(ledger,reserveLedger,meta,bytes(pilotNarrator));
assert.equal(ledger.forwarded,1);
assert.equal(record.reservedMicro,expectedReservation);
assert.equal(ledger.reservedMicro,expectedReservation);
record.status = 502; // No refund for upstream failure.
assert.equal(ledger.reservedMicro,expectedReservation);
assert.throws(()=>admitForwardedRequest(ledger,reserveLedger,{...meta,upstreamPath:embed},bytes(pilotEmbedding)),/budget exhausted/);
assert.equal(ledger.requests.length,1);
assert.equal(ledger.reservedMicro,ledger.requests.reduce((n,r)=>n+r.reservedMicro,0));
assert.doesNotMatch(JSON.stringify(ledger),/Morgan|DeepInfra|system/);
const ordinary = {forwarded:0,reservedMicro:null,requests:[]};
assert.equal(admitForwardedRequest(ordinary,null,{...meta,providerName:"openrouter"},bytes(pilotNarrator)).reservedMicro,null);
assert.equal(ordinary.reservedMicro,null);
// The observed API embedding model alias is documented. Absence of response
// provider/revision is explicitly unverified, not a forged provider match.
const aliasResponse = {id:"embd-fixture",object:"list",model:pilotEmbedding.model,
  data:[{object:"embedding",index:0,embedding:[0.123]}],usage:{prompt_tokens:8,total_tokens:8}};
async function pilotResponse(response, shouldPass, body = pilotEmbedding, contentType = "application/json") {
  const seen = [];
  const p = instrument(pilotEnv,async () => new Response(typeof response === "string" ? response : JSON.stringify(response),{headers:{"content-type":contentType}}),r=>seen.push(r));
  p.hooks.start(0,"synthetic fixture");
  await p.wrapped(origin+(body.input ? embed : path),{method:"POST",body:bytes(body)});
  if (shouldPass) await p.hooks.end({});
  else await assert.rejects(p.hooks.end({}));
  return seen[0].calls[0];
}
const aliasCall = await pilotResponse(aliasResponse,true);
assert.equal(aliasCall.attribution,"embedding model matched; serving provider and revision unverified");
assert.equal(aliasCall.provider,undefined);
assert.equal(aliasCall.pin.revision,null);
assert.equal(aliasCall.usd,null);
assert.equal(aliasCall.id,"embd-fixture");
// Exact response shape observed in the stopped D-535 pilot. Keep the raw
// model and provider fields; this is not serving revision proof.
const bareAliasCall = await pilotResponse({...aliasResponse, model:"text-embedding-3-small", provider:"Azure"},true);
assert.equal(bareAliasCall.reportedModel,"text-embedding-3-small");
assert.equal(bareAliasCall.provider,"Azure");
assert.equal(bareAliasCall.pin.revision,null);
assert.equal(bareAliasCall.attribution,"embedding model matched; serving provider and revision unverified");
assert.equal(bareAliasCall.identityConflict,undefined);
for (const override of [
  {provider:"OpenAI"}, {provider:"azure"}, {provider_name:"OpenAI"},
  {model:"text-embedding-3-large"}, {model:"other/text-embedding-3-small"},
  {model:"text-embedding-3-small-2026"}, {revision:"unknown"}, {model_revision:"unknown"},
  {is_byok:true}, {usage:{is_byok:true}}, {openrouter_metadata:{is_byok:true}},
]) assert.ok((await pilotResponse({...aliasResponse,model:"text-embedding-3-small",provider:"Azure",...override},false)).error);

assert.doesNotMatch(JSON.stringify(aliasCall),/0\.123/);
const aliasReport = report([{id:"mimo-adaptive",arm:"vesper",calls:[aliasCall],evidence:{}}],true);
assert.equal(aliasReport.embeddingAttributionIncomplete,1);
assert.equal(aliasReport.evidenceStatus,"inconclusive"); // No reported cost.
assert.ok(aliasReport.timeline[0].captureIssues.some(x=>x.issue === "usage unavailable"));
assert.equal(aliasReport.privacy,"unverified by trace");
for (const override of [
  {model:"another/model"},{provider:"OpenAI"},{provider_name:"OpenAI"},
  {revision:"unknown/rev"},{is_byok:true},{usage:{is_byok:true}},
  {openrouter_metadata:{is_byok:true}},{usage:{cost:1}},{usage:{cost:-1}},{usage:{prompt_tokens:1000000}},
]) assert.ok((await pilotResponse({...aliasResponse,...override},false)).error);
const chatResponse = {model:mimo+"-20260921",provider:"DeepInfra",choices:[{delta:{content:"fixture"},finish_reason:"stop"}],
  usage:{prompt_tokens:8,completion_tokens:2,cost:0.000004}};
assert.equal((await pilotResponse(chatResponse,true,pilotNarrator)).attribution,"matched provider and revision");
const missingTextProvider = await pilotResponse({...chatResponse,provider:undefined},true,pilotNarrator);
assert.equal(missingTextProvider.attribution,"unverified");
assert.ok(missingTextProvider.captureIssues.includes("unverified provider or revision"));
// The corrected retry returned the exact requested canonical MiMo model
// without a serving revision. Apply the same narrowly scoped rule to the
// exact pinned DeepSeek helper, which has not yet been observed live.
const helper = "deepseek/deepseek-v4.1-flash";
const pilotAgent = {...pilotNarrator,model:helper,stream:false,max_tokens:600,provider:pilotRoutes[1].routing};
for (const body of [pilotNarrator,pilotAgent]) {
  const canonical = {...chatResponse,model:body.model};
  const call = await pilotResponse(canonical,true,body);
  assert.equal(call.reportedModel,body.model);
  assert.equal(call.provider,"DeepInfra");
  assert.equal(call.attribution,"text model and provider matched; serving revision unverified");
  const summary = report([{id:"mimo-adaptive",arm:"vesper",calls:[call],evidence:{}}],true);
  assert.equal(summary.textRevisionUnverified,1);
  assert.equal(summary.timeline[0].textRevisionUnverified,1);
  assert.equal(summary.evidenceStatus,"requires blind review (text serving revision unverified)");
  const revision = pilotRoutes.find(r=>r.pin.model === body.model).pin.revision;
  for (const metadata of [
    {revision}, {model_revision:revision}, {revision,model_revision:revision,service_tier:"default"},
  ]) {
    const exact = await pilotResponse({...canonical,...metadata},true,body);
    assert.equal(exact.reportedModel,body.model);
    assert.equal(exact.attribution,"matched provider and revision");
    const result = report([{id:"mimo-adaptive",arm:"vesper",calls:[exact],evidence:{}}],true);
    assert.equal(result.textRevisionUnverified,0);
    assert.equal(result.evidenceStatus,"requires blind review");
  }
  for (const override of [
    {model:body.model+"-wrong-date"}, {model:"other/model"},
    {provider:"Other"}, {provider_name:"Other"},
    {revision:"wrong-date"}, {model_revision:"wrong-date"}, {revision,model_revision:"wrong-date"},
    {service_tier:"flex"}, {service_tier:"priority"}, {service_tier:"ultrafast"}, {service_tier:"fast"},
    {is_byok:true}, {usage:{is_byok:true}}, {openrouter_metadata:{is_byok:true}},
  ]) assert.ok((await pilotResponse({...canonical,...override},false,body)).error);
}
// Preserve app-native budgets (including helper reasoning allowance); when
// absent, insert the exact reviewed finite ceiling. Refusals must never be
// silently clipped or forwarded, and reserve the entire resulting budget.
for (const body of [pilotNarrator,pilotAgent]) {
  const role = body.stream ? 0 : 1;
  const rates = pilotBudget.roleRatesMicroPerMillion[role];
  for (const explicit of [undefined, 400, 4000, 8192]) {
    const sent = await pilotResponse({...chatResponse,model:body.model},true,
      {...body,max_tokens:explicit,...(explicit === 4000 ? {reasoning:{enabled:true,effort:"high",exclude:true}} : {})});
    const expected = explicit ?? 8192;
    assert.equal(sent.body.max_tokens,expected);
    const tokens = pilotTokenAllowance(bytes(sent.body).length,expected,false);
    assert.equal(sent.reservedMicro,Math.ceil((tokens.input*rates[0]+tokens.output*rates[1])/1e6));
    assert.equal(sent.tokenAllowance.output,2*expected+256);
  }
  const budgetBody = {...body,max_tokens:8192};
  const tokens = pilotTokenAllowance(bytes(budgetBody).length,8192,false);
  const fullReservation = Math.ceil((tokens.input*rates[0]+tokens.output*rates[1])/1e6);
  const bounded = diagnosticPolicy({...pilotEnv,PROBE_CAP_MICRO:String(fullReservation)},96);
  assert.throws(()=>bounded(path,bytes({...budgetBody,max_tokens:8193})),/Unapproved/);
  assert.equal(bounded(path,bytes(budgetBody)),fullReservation);
  assert.throws(()=>bounded(path,bytes(budgetBody)),/budget exhausted/);
  for (const invalid of [8193,null,0]) {
    let forwarded = 0;
    const p = instrument(pilotEnv,async()=>{forwarded++;throw Error("unexpected forward");},()=>{});
    p.hooks.start(0,"fixture");
    await assert.rejects(p.wrapped(origin+path,{method:"POST",body:bytes({...body,max_tokens:invalid})}),/before unapproved request/);
    assert.equal(forwarded,0);
  }
}
// Regression: app JSON parsing accepts leading whitespace; the recorder must
// also parse it and preserve real provider metadata without logging vectors.
const pricedEmbedding = {...aliasResponse,provider:"Azure",usage:{prompt_tokens:8,total_tokens:8,cost:0.00000016}};
for (const prefix of [" ", "\r\n\t", "\uFEFF"]) {
  const raw = prefix+JSON.stringify(pricedEmbedding);
  assert.equal((await new Response(raw).json()).model,pilotEmbedding.model);
  const observed = await pilotResponse(raw,true,pilotEmbedding);
  assert.equal(observed.reportedModel,pilotEmbedding.model);
  assert.equal(observed.usd,0.00000016);
  assert.equal(observed.captureIssues,undefined);
}
for (const raw of [" ", "{malformed", "not JSON", "[]"]) {
  const missing = await pilotResponse(raw,true,pilotEmbedding);
  assert.equal(missing.error,undefined);
  assert.equal(missing.usd,undefined);
  assert.ok(missing.captureIssues.length);
  assert.equal(report([{id:"mimo-adaptive",arm:"vesper",calls:[missing],evidence:{}}],true).evidenceStatus,"inconclusive");
}
// A recorder clone failure must not consume or replace the app's valid
// response or prevent another otherwise-authorized request in that turn.
const cloneRows = [];
let cloneRequests = 0;
const cloneFailure = instrument(pilotEnv,async () => {
  cloneRequests++;
  const response = new Response(JSON.stringify(pricedEmbedding));
  if (cloneRequests === 1) response.clone = ()=>{ throw Error("private-error-must-not-be-recorded"); };
  return response;
}, row=>cloneRows.push(row));
cloneFailure.hooks.start(0,"fixture");
for (let n=0;n<2;n++) {
  const reply = await cloneFailure.wrapped(origin+embed,{method:"POST",body:bytes(pilotEmbedding)});
  assert.equal((await reply.json()).model,pilotEmbedding.model);
}
await cloneFailure.hooks.end({});
assert.equal(cloneRequests,2);
assert.ok(cloneRows[0].calls[0].captureIssues.includes("unreadable response"));
assert.equal(cloneRows[0].calls[0].error,undefined);
assert.doesNotMatch(JSON.stringify(cloneRows),/private-error-must-not-be-recorded/);
const noEmbeddingProvider = await pilotResponse({...pricedEmbedding,model:"text-embedding-3-small",provider:undefined},true);
assert.equal(noEmbeddingProvider.attribution,"unverified");
assert.ok(noEmbeddingProvider.captureIssues.includes("unverified provider or revision"));
const noModel = await pilotResponse({...pricedEmbedding,model:undefined},true);
assert.equal(noModel.attribution,"unverified");
assert.ok(noModel.captureIssues.includes("unverified provider or revision"));
const sse = (...packets)=>packets.map(p=>"data: "+JSON.stringify(p)+"\n\n").join("")+"data: [DONE]\n\n";
const canonicalMiMo = {...chatResponse,model:mimo};
assert.equal((await pilotResponse(sse(canonicalMiMo,{model:mimo,usage:{completion_tokens:1}}),true,pilotNarrator)).attribution,
  "text model and provider matched; serving revision unverified");
assert.equal((await pilotResponse(sse(canonicalMiMo,{revision:mimo+"-20260921",service_tier:"default"}),true,pilotNarrator)).attribution,
  "matched provider and revision");
for (const conflict of [{model:mimo+"-20260921"}, {provider:"Other"}, {revision:"wrong-date"}, {service_tier:"priority"}]) {
  assert.ok((await pilotResponse(sse(canonicalMiMo,conflict,canonicalMiMo),false,pilotNarrator)).error);
}
const multiline = ": OPENROUTER PROCESSING\r\n\r\ndata: {\r\ndata: \"model\": \""+mimo+"\",\r\ndata: \"provider\": \"DeepInfra\",\r\ndata: \"choices\": [{\"delta\": {\"content\": \"fixture\"}, \"finish_reason\": \"stop\"}]}\r\n\r\ndata: [DONE]\r\n";
const multilineCall = await pilotResponse(multiline,true,pilotNarrator,"text/event-stream");
assert.equal(multilineCall.output,"fixture");
assert.equal(multilineCall.finish,"stop");
const brokenStream = await pilotResponse(sse(canonicalMiMo)+"data: {bad\n\n",true,pilotNarrator,"text/event-stream");
assert.ok(brokenStream.captureIssues.includes("unreadable response"));
assert.ok((await pilotResponse("data: {bad\n\n"+sse({...canonicalMiMo,provider:"Other"}),false,pilotNarrator,"text/event-stream")).error);
assert.ok((await pilotResponse(sse({...canonicalMiMo,usage:{cost:1}})+"data: {bad\n\n",false,pilotNarrator,"text/event-stream")).error);
const textAliasPair = structuredClone(adaptiveRows);
for (const row of textAliasPair) {
  const n = row.calls.find(c=>c.kind === "narrator");
  n.pin = pilotRoutes[0].pin;
  n.body = {...n.body,provider:pilotRoutes[0].routing,service_tier:"default"};
  n.attributionMode = pilotRoutes[0].attributionMode;
  n.provider = "DeepInfra";
  n.reportedModel = row.index === 0 ? mimo : pilotRoutes[0].pin.revision;
}
verifyAdaptivePair(adaptiveScene,textAliasPair);
const missingCapturePair = structuredClone(textAliasPair);
const gapRow = missingCapturePair.find(r=>r.index === 0);
const gapNarrator = gapRow.calls.find(c=>c.kind === "narrator");
delete gapNarrator.provider;
delete gapNarrator.reportedModel;
delete gapNarrator.finish;
gapNarrator.status = 200;
gapNarrator.captureIssues = ["unreadable response"];
verifyAdaptivePair(adaptiveScene,missingCapturePair);
assert.equal(report(missingCapturePair,true).evidenceStatus,"inconclusive");
for (const corrupt of [
  r=>r.visible = "",
  r=>r.evidence.reply.meta.narratorRun.finishReason = "length",
  r=>r.evidence.reply.meta.stopped = true,
  r=>r.evidence.records.transcript = [],
  r=>r.calls.find(c=>c.kind==="narrator").finish = "length",
  r=>r.calls.find(c=>c.kind==="narrator").identityConflict = true,
  r=>r.calls.find(c=>c.kind==="narrator").provider = "Other",
  r=>r.calls.find(c=>c.kind==="narrator").error = "rate exceeds reservation",
  r=>r.calls.find(c=>c.kind==="narrator").body.provider.only = ["deepinfra"],
]) {
  const bad = structuredClone(missingCapturePair);
  corrupt(bad.find(r=>r.index === 0));
  assert.throws(()=>verifyAdaptivePair(adaptiveScene,bad));
}
for (const corrupt of [
  c=>delete c.attributionMode,
  c=>c.body.provider.allow_fallbacks = true,
  c=>c.body.provider.only = ["deepinfra"],
  c=>c.body.service_tier = "priority",
  c=>delete c.provider,
  c=>c.pin.revision = "other/revision",
  c=>c.reportedRevision = "wrong-date",
  c=>c.reportedServiceTier = "priority",
]) {
  const bad = structuredClone(textAliasPair);
  corrupt(bad.find(r=>r.index === 0).calls.find(c=>c.kind === "narrator"));
  assert.throws(()=>verifyAdaptivePair(adaptiveScene,bad));
}

// A documented embedding gap is allowed only in the adaptive verification path,
// not the legacy paired checks or on other request routes.
const aliasPair = structuredClone(adaptiveRows);
aliasPair.find(r=>r.arm === "vesper").calls.push(aliasCall,bareAliasCall);
verifyAdaptivePair(adaptiveScene,aliasPair);
const badAliasPair = structuredClone(aliasPair);
badAliasPair.find(r=>r.arm === "vesper").calls.at(-1).body.provider.zdr = false;
assert.throws(()=>verifyAdaptivePair(adaptiveScene,badAliasPair));
const bareWithoutProviderPair = structuredClone(aliasPair);
delete bareWithoutProviderPair.find(r=>r.arm === "vesper").calls.at(-1).provider;
// Missing provider evidence can no longer halt D-535 when the exact
// route and real persisted exchange are otherwise confirmed.
verifyAdaptivePair(adaptiveScene,bareWithoutProviderPair);
assert.equal(report(bareWithoutProviderPair,true).evidenceStatus,"inconclusive");
bareWithoutProviderPair.find(r=>r.arm === "vesper").calls.at(-1).provider = "Other";
assert.throws(()=>verifyAdaptivePair(adaptiveScene,bareWithoutProviderPair));

const ignored = instrument(env,async () => assert.fail("ignored route reached upstream"),() => {});
ignored.hooks.start(0,"fixture");
await assert.rejects(ignored.wrapped(origin+path,{method:"POST",body:bytes({...payload,provider:{ignore:["mock"]}})}),/unapproved/);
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
console.log("Offline checks passed. Four-narrator benchmark, 15 scenarios, 4 matched pairs, synthetic wire capture and blinded report, known-fact isolation, fault injection, privacy, model, cap and database guards. No gameplay measured.");
