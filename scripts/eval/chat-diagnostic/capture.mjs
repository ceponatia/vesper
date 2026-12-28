// Observe the actual SDK requests. Never serialize HTTP headers, raw provider
// errors, reasoning fields or embedding vectors. Only synthetic input is allowed.
import { diagnosticPolicy, diagnosticRoutes } from "../sandbox/broker.mjs";
import { isDeepStrictEqual } from "node:util";
import { randomInt } from "node:crypto";

const origin = "https://openrouter.ai";
const route = "/api/v1/chat/completions";
const embedding = "/api/v1/embeddings";

function attributed(call) {
  return !!call.provider && !!call.reportedModel &&
    call.provider === call.pin?.provider && call.reportedModel === call.pin?.revision &&
    call.body.model === call.pin?.model && !call.identityConflict;
}

function observe(call, raw) {
  const chunks = raw.startsWith("{") ? [raw] : raw.split(/\r?\n/).filter(line => line.startsWith("data:"))
    .map(line => line.slice(5).trim()).filter(x => x && x !== "[DONE]");
  for (const chunk of chunks) {
    const packet = JSON.parse(chunk);
    if (packet.error) call.error = "provider";
    if ((packet.model != null && packet.model !== call.pin.revision) ||
        (packet.provider != null && packet.provider !== call.pin.provider) ||
        packet.openrouter_metadata?.is_byok === true || packet.usage?.is_byok === true || packet.is_byok === true) call.identityConflict = true;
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
  call.attribution = attributed(call) ? "matched provider and revision" : "unverified";
  if (!attributed(call)) call.error = "unverified provider or revision";
  if (call.kind === "narrator" && !call.output?.trim()) call.error = "empty narrator";
  if (!chunks.length) call.error = "empty wire response";
}

export function instrument(env, upstream, write) {
  const reserve = diagnosticPolicy(env, Number(env.PROBE_REQUESTS));
  const routes = diagnosticRoutes(env);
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
      body.service_tier = "default";
      body.usage = { include: true };
      if (body.stream) body.stream_options = { include_usage: true };
    }
    const { pin, routing } = routes.find(r => r.role === kind);
    const matches = slug => pin.endpoint === slug || pin.endpoint.startsWith(slug + "/");
    if (body.provider?.ignore?.some(matches) ||
        (body.provider?.only && !body.provider.only.some(matches))) refuse();
    body.provider = routing;
    const serialized = JSON.stringify(body);
    let reservedMicro;
    try {
      reservedMicro = reserve(url.pathname, Buffer.from(serialized));
    } catch {
      refuse();
    }
    const call = { kind, pin, body, reservedMicro, sentMs: now() };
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

export function report(rows, complete = false) {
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
  const seenRetrieval = new Set();
  const timeline = rows.map(r => {
    const issues = [];
    const count = kind => r.calls.filter(c => c.kind === kind).length;
    if (r.evidence.incomplete) issues.push("step incomplete");
    if ((r.input || r.operation === "regenerate") && r.arm === "vesper") {
      if (!count("embedding")) issues.push("no embedding request");
      if (!r.evidence.records?.states?.length) issues.push("missing persisted state");
      const records = r.evidence.records;
      const traceId = r.evidence.reply?.meta?.traceId;
      const expected = ["chat_memory_scribe", "chat_continuity", "chat_character_notes"];
      if (r.input && records?.participants?.length === 1) expected.push("chat_state.pulse");
      for (const leg of expected) {
        if (!traceId || !records?.agentRuns?.some(e => e.type === "agent_run" &&
            e.payload?.traceId === traceId && e.payload.legId === leg)) issues.push("missing run for " + leg);
      }
      if (count("agent") < expected.length) issues.push("check missing or skipped extraction/pulse");
      const trace = records?.states?.find(s => s.characterId === records.participants?.[0]?.characterId)?.lastMemoryTrace;
      if (!trace?.episodeSummary || trace.degraded !== false || !r.evidence.reply?.id ||
          !records?.storedEpisodes?.some(e => e.source === r.evidence.reply.id)) issues.push("missing or degraded extraction");
      const events = records?.retrieval ?? [];
      if (!Array.isArray(trace?.retrievedDetail) || !events.some(e => e.id && !seenRetrieval.has(e.id))) issues.push("check retrieval trace");
      if (r.id === "tea" && r.index === 4 && !trace?.retrievedDetail?.length) issues.push("no delayed recall hits");
      if (r.evidence.diagnostics?.length) issues.push("inspect turn diagnostics");
    }
    for (const event of r.evidence.records?.retrieval ?? []) seenRetrieval.add(event.id);
    if (r.calls.some(c => c.error)) issues.push("failed request");
    if (r.calls.some(c => !attributed(c))) issues.push("unverified provider or revision");
    return {
      id:r.id, arm:r.arm, step:r.index, operation:r.operation,
      firstMs:r.firstMs, lastMs:r.lastMs, readyMs:r.readyMs,
      narrator:count("narrator"), agents:count("agent"), embeddings:count("embedding"),
      issues, diagnostics:r.evidence.diagnostics,
    };
  });
  const evidenceStatus = !complete || !calls.length || timeline.some(r => r.issues.length)
    ? "inconclusive" : "requires blind review";
  return { evidenceStatus, privacy: "unverified by trace", timeline, blind: blind.sort((a,b) => a.ref.localeCompare(b.ref)), key, totals, calls: calls.length };
}

export function verifyPair(scene, rows) {
  for (const [index, step] of scene.steps.entries()) {
    const pair = rows.filter(r => r.index === index);
    if (pair.length !== 2 || new Set(pair.map(r => r.arm)).size !== 2) throw Error("Missing step");
    if (step.op === "fail" && pair.some(r => !r.injectedFailure || r.visible)) throw Error("Missing failure intervention");
    if (pair.some(row => row.calls.some(c => c.error || !attributed(c)))) throw Error("Unverified call identity or failure");
    if (!step.input && step.op !== "regenerate") continue;
    const settings = pair.map(row => {
      const narrators = row.calls.filter(c => c.kind === "narrator");
      if (narrators.length !== 1) throw Error("Missing or multiple narrator calls");
      const [narrator] = narrators;
      const req = narrator?.body;
      if (!req || !row.visible || !row.evidence.accepted || row.visible !== row.evidence.accepted) throw Error("Missing real narrator or saved answer");
      const { messages, ...rest } = req;
      const text = m => typeof m.content === "string" ? m.content : m.content.map(p => p.text).join("");
      if (messages.at(-1)?.role !== "user" || !text(messages.at(-1)).includes(step.input ?? scene.steps[index - 1].input)) throw Error("Player input absent from actual request");
      if (scene.steps[index-1]?.op === "delay") {
        const earlier = rows.filter(r => r.arm === row.arm && r.index < index - 1);
        if (messages.some(m => earlier.some(r => (m.role === "user" && r.input && text(m).includes(r.input)) ||
            (m.role === "assistant" && r.visible && text(m).includes(r.visible))))) throw Error("Delay failed");
      }
      return { rest, reportedModel: narrator.reportedModel, provider: narrator.provider };
    });
    if (!isDeepStrictEqual(...settings)) throw Error("Unmatched narrator settings");
  }
}
