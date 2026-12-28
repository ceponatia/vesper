// Observe the actual SDK requests. Never serialize HTTP headers, raw provider
// errors, reasoning fields or embedding vectors. Only synthetic input is allowed.
import { diagnosticPolicy } from "../sandbox/broker.mjs";
import { isDeepStrictEqual } from "node:util";
import { randomInt } from "node:crypto";

const origin = "https://openrouter.ai";
const route = "/api/v1/chat/completions";
const embedding = "/api/v1/embeddings";
const privacy = { zdr: true, data_collection: "deny", allow_fallbacks: false };

function observe(call, raw) {
  const chunks = raw.startsWith("{") ? [raw] : raw.split(/\r?\n/).filter(line => line.startsWith("data:"))
    .map(line => line.slice(5).trim()).filter(x => x && x !== "[DONE]");
  for (const chunk of chunks) {
    const packet = JSON.parse(chunk);
    if (packet.error) call.error = "provider";
    if (packet.model) call.reportedModel = packet.model;
    if (packet.provider) call.provider = packet.provider;
    if (packet.id) call.id = packet.id;
    const choice = packet.choices?.[0];
    if (choice?.finish_reason) call.finish = choice.finish_reason;
    const content = choice?.message?.content ?? choice?.delta?.content;
    if (typeof content === "string") call.output = (call.output ?? "") + content;
    if (packet.usage) {
      const u = packet.usage;
      call.inputTokens = u.prompt_tokens ?? null;
      call.outputTokens = u.completion_tokens ?? (call.kind === "embedding" ? 0 : null);
      call.reasoningTokens = u.completion_tokens_details?.reasoning_tokens ?? null;
      call.usd = typeof u.cost === "number" ? u.cost : null;
      if (call.usd * 1e6 > call.reservedMicro) call.error = "rate exceeds reservation";
    }
  }
  if (call.kind === "narrator" && !call.output?.trim()) call.error = "empty narrator";
  if (!chunks.length) call.error = "empty wire response";
}

export function instrument(env, upstream, write) {
  const reserve = diagnosticPolicy(env, Number(env.PROBE_REQUESTS));
  let current;
  let pending = [];
  let blocked = false;
  const now = () => Math.round(performance.now() - current.started);
  function refuse() {
    blocked = true;
    throw Error("Diagnostic stopped before unapproved request");
  }
  const hooks = {
    start(index, input) {
      if (blocked || current) refuse();
      current = { index, input, started: performance.now(), visible: "", calls: [] };
    },
    failNext() { current.fault = true; },
    delta(text) {
      if (!text) return;
      current.visible += text;
      current.firstMs ??= now();
      current.lastMs = now();
    },
    ready() { current.readyMs = now(); },
    async flushIncomplete() {
      if (!current) return;
      await Promise.allSettled(pending);
      const row = { ...current };
      delete row.started;
      current = undefined;
      write({ ...row, evidence: { incomplete: true } });
    },
    async end(evidence) {
      current.readyMs ??= now();
      await Promise.all(pending);
      pending = [];
      const row = { ...current };
      delete row.started;
      current = undefined;
      write({ ...row, evidence });
      if (blocked || row.calls.some(c => c.error)) refuse();
    },
  };
  const wrapped = async (input, init) => {
    if (blocked || !current) refuse();
    const turn = current;
    const request = new Request(input, init);
    const url = new URL(request.url);
    if (request.method !== "POST" || url.origin !== origin || url.search || ![route, embedding].includes(url.pathname)) refuse();
    const body = await request.json();
    const kind = url.pathname === embedding ? "embedding" : body.model === env.PROBE_MODEL ? "narrator" : "agent";
    if (kind === "narrator" && turn.fault) {
      turn.injectedFailure = true;
      return new Response('{"error":{"message":"synthetic failed reply"}}', { status: 400, headers: { "content-type": "application/json" } });
    }
    if (kind !== "embedding") {
      body.max_tokens = Math.min(body.max_tokens ?? 1024, kind === "narrator" ? 1024 : 600);
      body.usage = { include: true };
      if (body.stream) body.stream_options = { include_usage: true };
    }
    body.provider = { ...body.provider, ...privacy };
    const serialized = JSON.stringify(body);
    let reservedMicro;
    try {
      reservedMicro = reserve(url.pathname, Buffer.from(serialized));
    } catch {
      refuse();
    }
    const call = { kind, body, reservedMicro, sentMs: now() };
    turn.calls.push(call);
    try {
      const headers = new Headers(request.headers);
      headers.delete("content-length");
      const response = await upstream(request.url, { method: "POST", body: serialized, headers,
        redirect: "error", signal: AbortSignal.any([request.signal, AbortSignal.timeout(90000)]) });
      call.status = response.status;
      if (!response.ok) {
        call.error = "http";
        blocked = true;
      } else {
        pending.push(response.clone().text().then(raw => observe(call, raw))
          .catch(() => { call.error = "unreadable response"; })
          .finally(() => { if (call.error) blocked = true; call.finishedMs = Math.round(performance.now() - turn.started); }));
      }
      return response;
    } catch {
      call.error = "transport";
      refuse();
    }
  };
  return { hooks, wrapped };
}

// Diagnostic only. Re-use the exact delayed Vesper request with one extra
// established fact. Does not pass through settlement or alter the conversation.
export async function knownProbe(capture, scene, original) {
  const body = structuredClone(original);
  const system = body.messages.find(m => m.role === "system");
  if (!system || !scene.known) throw Error("Missing known-fact context");
  const note = "\nConfirmed memory for Morgan: " + scene.known;
  if (typeof system.content === "string") system.content += note;
  else system.content.push({ type: "text", text: note });
  const h = capture.hooks;
  h.start(scene.steps.length - 1, scene.steps.at(-1).input);
  const response = await capture.wrapped(origin + route, {
    method: "POST", body: JSON.stringify(body), headers: { "content-type": "application/json" },
  });
  await response.text();
  await h.end({ diagnosticOnly: true });
}

export function report(rows) {
  const calls = rows.flatMap(r => r.calls);
  const totals = {};
  for (const key of ["inputTokens", "outputTokens", "reasoningTokens", "usd", "reservedMicro"]) {
    const known = calls.map(c => c[key]).filter(Number.isFinite);
    totals[key] = { reported: known.length ? known.reduce((a,b) => a+b,0) : null, missing: calls.length - known.length };
  }
  const blind = [];
  const key = {};
  for (const id of new Set(rows.map(r => r.id))) {
    const group = rows.filter(r => r.id === id);
    for (const arm of new Set(group.map(r => r.arm))) {
      if (arm === "known") continue;
      const ref = String(randomInt(100000, 999999));
      if (key[ref]) throw Error("Review code collision");
      key[ref] = { id, arm };
      blind.push({ ref, dialogue: group.filter(r => r.arm === arm).map(r => ({
        operation: r.operation ?? "send", player: r.input, reply: r.visible || r.evidence.accepted || "",
      })) });
    }
  }
  const timeline = rows.map(r => {
    const issues = [];
    const count = kind => r.calls.filter(c => c.kind === kind).length;
    if (r.evidence.incomplete) issues.push("step incomplete");
    if (r.input && r.arm === "vesper") {
      if (!count("embedding")) issues.push("no embedding request");
      if (count("agent") < 4) issues.push("check missing or skipped extraction/pulse");
      if (!r.evidence.records?.states?.length) issues.push("missing persisted state");
      if (!r.evidence.records?.states?.some(s => Array.isArray(s.lastMemoryTrace?.retrievedDetail))) issues.push("check retrieval trace");
    }
    if (r.calls.some(c => c.error)) issues.push("failed request");
    if (r.calls.some(c => !c.reportedModel)) issues.push("model identity incomplete");
    if (r.calls.some(c => c.reportedModel && c.body.model !== c.reportedModel)) issues.push("check returned model revision");
    return {
      id:r.id, arm:r.arm, step:r.index, operation:r.operation,
      firstMs:r.firstMs, lastMs:r.lastMs, readyMs:r.readyMs,
      narrator:count("narrator"), agents:count("agent"), embeddings:count("embedding"),
      issues, diagnostics:r.evidence.diagnostics,
    };
  });
  return { timeline, blind: blind.sort((a,b) => a.ref.localeCompare(b.ref)), key, totals, calls: calls.length };
}

export function verifyPair(scene, rows) {
  for (const [index, step] of scene.steps.entries()) {
    const pair = rows.filter(r => r.index === index);
    if (pair.length !== 2 || new Set(pair.map(r => r.arm)).size !== 2) throw Error("Missing step");
    if (step.op === "fail" && pair.some(r => !r.injectedFailure || r.visible)) throw Error("Missing failure intervention");
    if (!step.input) continue;
    const settings = pair.map(row => {
      const narrator = row.calls.find(c => c.kind === "narrator");
      const req = narrator?.body;
      if (!req || !row.visible || !row.evidence.accepted) throw Error("Missing real narrator or saved answer");
      const { messages, ...rest } = req;
      const text = m => typeof m.content === "string" ? m.content : m.content.map(p => p.text).join("");
      if (messages.at(-1)?.role !== "user" || !text(messages.at(-1)).includes(step.input)) throw Error("Player input absent from actual request");
      if (scene.steps[index-1]?.op === "delay" && messages.some(m => m.role === "user" &&
        scene.steps.slice(0,index-1).some(s => s.input && text(m).includes(s.input)))) throw Error("Delay failed");
      return { rest, reportedModel: narrator.reportedModel };
    });
    if (!isDeepStrictEqual(...settings)) throw Error("Unmatched narrator settings");
  }
}
