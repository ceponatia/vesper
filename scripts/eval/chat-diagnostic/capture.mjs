// Observe the actual SDK requests. Never serialize HTTP headers, raw provider
// errors, reasoning fields or embedding vectors. Only synthetic input is allowed.
import { diagnosticBudget, diagnosticPolicy, diagnosticRoute, diagnosticRoutes, isSmallPilotEmbeddingRoute, isSmallPilotTextRoute, pilotTokenAllowance } from "../sandbox/broker.mjs";
import { isDeepStrictEqual } from "node:util";
import { randomInt } from "node:crypto";
import { instruction } from "./benchmark.mjs";

const origin = "https://openrouter.ai";
const route = "/api/v1/chat/completions";
const embedding = "/api/v1/embeddings";

function attributed(call) {
  return !!call.provider && !!call.reportedModel &&
    call.provider === call.pin?.provider && call.reportedModel === call.pin?.revision &&
    call.body.model === call.pin?.model && !call.identityConflict;
}

// The first isolated D-535 request reported Azure's native bare model ID.
// Accept that exact spelling only with the exact reviewed request route AND
// explicit Azure response attribution. Never normalize arbitrary model IDs.
function matchesEmbeddingAlias(call, model, provider) {
  return isSmallPilotEmbeddingRoute(call) &&
    (model === call.pin.model || (model === "text-embedding-3-small" && provider === "Azure"));
}

function acceptedEmbeddingAlias(call) {
  return matchesEmbeddingAlias(call, call.reportedModel, call.provider) &&
    (call.provider === undefined || call.provider === call.pin.provider) && !call.identityConflict;
}

const nonDefaultTier = tier => ["flex", "priority", "ultrafast", "fast"].includes(tier);
const textRevisionCompatible = call =>
  [call.reportedRevision, call.reportedModelRevision].every(v => v === undefined || v === call.pin?.revision) &&
  !nonDefaultTier(call.reportedServiceTier);

function acceptedTextAlias(call) {
  return isSmallPilotTextRoute(call) && call.reportedModel === call.pin.model &&
    call.provider === call.pin.provider && !call.identityConflict && textRevisionCompatible(call);
}

function matchedTextRevision(call) {
  return acceptedTextAlias(call) &&
    [call.reportedRevision, call.reportedModelRevision].some(v => v === call.pin.revision);
}
const unverifiedTextRevision = call => acceptedTextAlias(call) && !matchedTextRevision(call);

function acceptedAdaptiveAttribution(call) {
  if (call.attributionMode === "d535-text-canonical") {
    return isSmallPilotTextRoute(call) && textRevisionCompatible(call) &&
      (attributed(call) || acceptedTextAlias(call));
  }
  return attributed(call) || acceptedEmbeddingAlias(call);
}

// Recorder gaps are not provider or app failures. Only the exact synthetic
// D-535 routes can continue on incomplete capture; no other scene can.
const pilotCapture = call => isSmallPilotEmbeddingRoute(call) || isSmallPilotTextRoute(call);
function captureIssue(call, issue) {
  if (pilotCapture(call)) {
    call.captureIssues ??= [];
    if (!call.captureIssues.includes(issue)) call.captureIssues.push(issue);
  } else call.error ??= issue;
}

function compatiblePilotCapture(call) {
  if (!pilotCapture(call) || call.identityConflict ||
      (call.provider != null && call.provider !== call.pin.provider)) return false;
  const model = call.reportedModel;
  if (isSmallPilotTextRoute(call)) return textRevisionCompatible(call) &&
    (model == null || model === call.pin.model || model === call.pin.revision);
  return call.reportedRevision === undefined && call.reportedModelRevision === undefined &&
    (model == null || model === call.pin.model || model === "text-embedding-3-small");
}

function adaptiveCaptureGap(call) {
  return compatiblePilotCapture(call) && !call.error && call.status >= 200 && call.status < 300 &&
    Array.isArray(call.captureIssues) && call.captureIssues.length > 0;
}

// Use body shape as a fallback for mislabelled content types; leading
// whitespace is valid JSON. SSE data fields belong to an event, so join
// multiple data lines. Never record raw bodies, headers or parser messages.
function* responsePackets(raw, contentType) {
  const trimmed = raw.trim();
  if (!trimmed) return;
  const type = contentType?.split(";")[0].trim().toLowerCase();
  if (trimmed.startsWith("{") || trimmed.startsWith("[") && trimmed !== "[DONE]" ||
      (type === "application/json" || type?.endsWith("+json")) &&
      !/^(?:data:|:|event:|id:|retry:)/.test(trimmed)) {
    yield trimmed;
    return;
  }
  if (type !== "text/event-stream" && !/^(?:data:|:|event:|id:|retry:)/.test(trimmed)) {
    yield trimmed; // Leads to a generic unreadable-response code, never raw output.
    return;
  }
  let data = [];
  for (const line of raw.replace(/^\uFEFF/, "").split(/\r\n|\r|\n/)) {
    if (line === "") {
      if (data.length) yield data.join("\n");
      data = [];
    } else if (line.startsWith("data:")) data.push(line.slice(5).replace(/^ /, ""));
  }
  if (data.length) yield data.join("\n");
}

function observe(call, raw, contentType) {
  const aliasOnly = isSmallPilotEmbeddingRoute(call);
  const textAlias = isSmallPilotTextRoute(call);
  let packets = 0;
  for (const chunk of responsePackets(raw, contentType)) {
    if (!chunk.trim() || chunk.trim() === "[DONE]") continue;
    let packet;
    try {
      packet = JSON.parse(chunk);
      if (!packet || typeof packet !== "object" || Array.isArray(packet)) throw Error("Invalid packet");
    } catch {
      captureIssue(call, "unreadable response");
      continue;
    }
    packets++;
    if (packet.error) call.error = "provider";
    const modelMatches = aliasOnly
      ? packet.model === call.pin.model || packet.model === "text-embedding-3-small"
      : packet.model === call.pin.revision || (textAlias && packet.model === call.pin.model);
    if ((packet.model != null && !modelMatches) ||
        ((aliasOnly || textAlias) && packet.model != null && call.reportedModel != null && packet.model !== call.reportedModel) ||
        (packet.provider != null && packet.provider !== call.pin.provider) ||
        (aliasOnly && ((packet.provider_name != null && packet.provider_name !== call.pin.provider) ||
          packet.revision != null || packet.model_revision != null)) ||
        (textAlias && ((packet.provider_name != null && packet.provider_name !== call.pin.provider) ||
          (packet.revision != null && packet.revision !== call.pin.revision) ||
          (packet.model_revision != null && packet.model_revision !== call.pin.revision) ||
          nonDefaultTier(packet.service_tier))) ||
        packet.openrouter_metadata?.is_byok === true || packet.usage?.is_byok === true || packet.is_byok === true) call.identityConflict = true;
    if (packet.model) call.reportedModel = packet.model;
    if (textAlias && typeof packet.revision === "string") call.reportedRevision = packet.revision;
    if (textAlias && typeof packet.model_revision === "string") call.reportedModelRevision = packet.model_revision;
    if (textAlias && typeof packet.service_tier === "string") call.reportedServiceTier = packet.service_tier;
    if (packet.provider) call.provider = packet.provider;
    else if (aliasOnly && packet.provider_name) call.provider = packet.provider_name;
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
      if (call.tokenAllowance) {
        const invalidUsage = [call.inputTokens, call.outputTokens, call.reasoningTokens, call.usd]
          .some(value => value !== null && (!Number.isFinite(value) || value < 0));
        if (invalidUsage) call.error = "invalid usage";
        if (call.inputTokens > call.tokenAllowance.input || call.outputTokens > call.tokenAllowance.output ||
            call.reasoningTokens > call.tokenAllowance.output) call.error = "usage exceeds token allowance";
      }
    }
  }
  call.attribution = (attributed(call) || matchedTextRevision(call)) && acceptedAdaptiveAttribution(call) ? "matched provider and revision" :
    acceptedEmbeddingAlias(call) ? "embedding model matched; serving provider and revision unverified" :
    acceptedTextAlias(call) ? "text model and provider matched; serving revision unverified" : "unverified";
  if (call.identityConflict) call.error ??= "unverified provider or revision";
  else if (!acceptedAdaptiveAttribution(call)) captureIssue(call, "unverified provider or revision");
  if (call.kind === "narrator" && !call.output?.trim()) captureIssue(call, "empty narrator capture");
  if (!packets) captureIssue(call, "empty wire response");
  if (pilotCapture(call)) {
    if (call.kind === "narrator" && call.finish == null) captureIssue(call, "missing narrator finish");
    if (call.inputTokens == null || call.outputTokens == null || call.usd == null) captureIssue(call, "usage unavailable");
  }
}

export function instrument(env, upstream, write) {
  const reserve = diagnosticPolicy(env, Number(env.PROBE_REQUESTS));
  const routes = diagnosticRoutes(env);
  const budget = diagnosticBudget(env);
  const smallPilot = budget.profile === "d535-small-synthetic-pilot";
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
    const selected = diagnosticRoute(routes, url.pathname, body);
    if (!selected) refuse();
    const { role: kind, pin, routing, attributionMode } = selected;
    if (kind === "narrator" && turn.fault) {
      turn.injectedFailure = true;
      return new Response('{"error":{"message":"synthetic failed reply"}}', { status: 400, headers: { "content-type": "application/json" } });
    }
    if (kind !== "embedding") {
      // The D-535 smoke test should keep native explicit output/reasoning
      // budgets; only an absent cap needs a bounded fallback. An explicit
      // cap above the reviewed ceiling is refused by reserve, not clipped.
      if (smallPilot) {
        if (body.max_tokens === undefined) body.max_tokens = budget.roleOutputTokenCeilings[kind === "narrator" ? 0 : 1];
      } else {
        body.max_tokens = Math.min(body.max_tokens ?? 1024, kind === "narrator" ? 1024 : 600);
      }
      body.service_tier = "default";
      body.usage = { include: true };
      if (body.stream) body.stream_options = { include_usage: true };
    }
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
    const call = { kind, pin, body, reservedMicro, sentMs: now(), ...(attributionMode ? { attributionMode } : {}),
      ...(smallPilot ? { tokenAllowance: pilotTokenAllowance(Buffer.byteLength(serialized), body.max_tokens, kind === "embedding") } : {}) };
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
        pending.push(Promise.resolve().then(() => response.clone().text())
          .then(raw => observe(call, raw, response.headers.get("content-type")))
          .catch(() => {
            captureIssue(call, "unreadable response");
            call.attribution ??= "unverified";
          })
          .finally(() => {
            if (call.identityConflict) call.error ??= "unverified provider or revision";
            if (call.error) blocked = true;
            call.finishedMs = Math.round(performance.now() - turn.started);
          }));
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

// Report measured cost only when every dispatched call supplies it. Keep the
// sum of known values plus missing count for investigation (not a total bill).
function totalsFor(calls) {
  const result = {};
  for (const key of ["inputTokens", "outputTokens", "reasoningTokens", "usd", "reservedMicro"]) {
    const known = calls.map(c => c[key]).filter(Number.isFinite);
    result[key] = { reported: known.length ? known.reduce((a,b) => a+b,0) : null, missing: calls.length - known.length };
  }
  return result;
}
function usageFor(calls) {
  const totals = totalsFor(calls);
  return {
    calls: calls.length,
    totals,
    // Empty role means no request observed, not missing pricing for a request.
    allInUsd: !calls.length ? 0 : totals.usd.missing ? null : totals.usd.reported,
  };
}

function usageByRole(calls) {
  return Object.fromEntries(["narrator", "agent", "embedding"].map(role => [role, usageFor(calls.filter(c => c.kind === role))]));
}

// Current snapshots are cumulative; use IDs to avoid re-counting the same
// fact or episode on every turn. Masked rows are an experimental intervention,
// not normal Vesper retractions, and must never be reported as such.
function memoryChanges(before, row) {
  const records = row.evidence.records;
  if (!records?.storedFacts || !records?.storedEpisodes) return null;
  const earlier = new Map((before?.evidence.records?.storedFacts ?? []).map(f => [f.id, f]));
  const earlierEpisodes = new Set((before?.evidence.records?.storedEpisodes ?? []).map(e => e.id));
  const now = new Set(records.storedFacts.map(f => f.id));
  const masked = new Set(row.evidence.recallMask?.facts ?? []);
  const nowEpisodes = new Set(records.storedEpisodes.map(e => e.id));
  const maskedEpisodes = new Set(row.evidence.recallMask?.episodes ?? []);
  return {
    factsAdded: records.storedFacts.filter(f => !earlier.has(f.id)),
    factStatusChanges: records.storedFacts.flatMap(f => {
      const old = earlier.get(f.id);
      return old && (old.status !== f.status || old.supersededBy !== f.supersededBy)
        ? [{ id: f.id, from: old.status, to: f.status, supersededBy: f.supersededBy }] : [];
    }),
    factsMissing: [...earlier.keys()].filter(id => !now.has(id) && !masked.has(id)),
    episodesAdded: records.storedEpisodes.filter(e => !earlierEpisodes.has(e.id)),
    episodesMissing: [...earlierEpisodes].filter(id => !nowEpisodes.has(id) && !maskedEpisodes.has(id)),
    masked: row.evidence.recallMask ?? null,
  };
}

export function report(rows, complete = false) {
  const calls = rows.flatMap(r => r.calls);
  const totals = totalsFor(calls);
  const arms = Object.fromEntries([...new Set(rows.map(r => r.arm))].map(arm => {
    const armCalls = rows.filter(r => r.arm === arm).flatMap(r => r.calls);
    return [arm, { ...usageFor(armCalls), byRole: usageByRole(armCalls) }];
  }));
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
  const preceding = new Map();
  const timeline = rows.map(r => {
    const issues = [];
    const count = kind => r.calls.filter(c => c.kind === kind).length;
    if (r.evidence.incomplete) issues.push("step incomplete");
    if ((r.input || r.operation === "regenerate") && ["vesper","recall-off"].includes(r.arm)) {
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
      if (r.id === "tea" && r.index === 4 && r.arm === "vesper" && !trace?.retrievedDetail?.length) issues.push("no delayed recall hits");
      if (r.arm === "recall-off" && (!r.evidence.recallMask?.emptyBeforeTurn ||
          !Array.isArray(trace?.retrievedDetail) || trace.retrievedDetail.length ||
          trace?.retrievedFacts?.length || trace?.retrievedEpisodes?.length)) {
        issues.push("recall ablation not established");
      }
      if (r.evidence.diagnostics?.length) issues.push("inspect turn diagnostics");
    }
    for (const event of r.evidence.records?.retrieval ?? []) seenRetrieval.add(event.id);
    if (r.calls.some(c => c.error)) issues.push("failed request");
    if (r.calls.some(c => !acceptedAdaptiveAttribution(c))) issues.push("unverified provider or revision");
    const captureIssues = r.calls.flatMap(c => (c.captureIssues ?? []).map(issue => ({role:c.kind, issue})));
    if (captureIssues.length) issues.push("incomplete response capture");
    const embeddingAttributionIncomplete = r.calls.filter(c => acceptedEmbeddingAlias(c)).length;
    const textRevisionUnverified = r.calls.filter(unverifiedTextRevision).length;
    const ref = JSON.stringify([r.id, r.arm]);
    const memory = memoryChanges(preceding.get(ref), r);
    preceding.set(ref, r);
    return {
      id:r.id, arm:r.arm, step:r.index, operation:r.operation,
      firstMs:r.firstMs, lastMs:r.lastMs, readyMs:r.readyMs,
      narrator:count("narrator"), agents:count("agent"), embeddings:count("embedding"),
      issues, captureIssues, diagnostics:r.evidence.diagnostics, memory, usage: usageFor(r.calls), usageByRole: usageByRole(r.calls), embeddingAttributionIncomplete, textRevisionUnverified,
    };
  });
  const embeddingAttributionIncomplete = calls.filter(c => acceptedEmbeddingAlias(c)).length;
  const textRevisionUnverified = calls.filter(unverifiedTextRevision).length;
  const evidenceStatus = !complete || !calls.length || timeline.some(r => r.issues.length)
    ? "inconclusive" : textRevisionUnverified
      ? "requires blind review (text serving revision unverified)" : embeddingAttributionIncomplete
      ? "requires blind review (embedding attribution incomplete)" : "requires blind review";
  return { evidenceStatus, privacy: "unverified by trace", embeddingAttributionIncomplete, textRevisionUnverified, timeline, blind: blind.sort((a,b) => a.ref.localeCompare(b.ref)), key, totals, allInUsd: usageFor(calls).allInUsd, usageByRole: usageByRole(calls), arms, calls: calls.length };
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

// Same actual game pipeline in both arms. The test-only masking proof is
// separate from a narrator behaving as expected. A correct answer with an
// empty RAG scope can still come from recap or scene/character context.
export function verifyRecallPair(scene, rows) {
  if (scene.id !== "tea" || rows.length !== scene.steps.length * 2 ||
      rows.some(r => !["vesper", "recall-off"].includes(r.arm))) throw Error("Invalid recall pair");
  verifyPair(scene, rows);
  verifyRecallEvidence(rows);
}

function verifyRecallEvidence(rows, adaptive = false) {
  const groups = new Set();
  const chats = new Set();
  let archive;
  for (const arm of new Set(rows.map(r => r.arm))) {
    const selected = rows.filter(r => r.arm === arm);
    const participant = selected[0]?.evidence.records?.participants?.[0];
    const chatId = selected[0]?.evidence.reply?.chatId;
    if (!participant?.memoryGroupId || !chatId || groups.has(participant.memoryGroupId) || chats.has(chatId)) {
      throw Error("Reused or incomplete recall fixture");
    }
    groups.add(participant.memoryGroupId);
    chats.add(chatId);
    let previous;
    for (const row of selected) {
      const records = row.evidence.records;
      const current = records?.participants?.[0];
      if (records?.participants?.length !== 1 || current.memoryGroupId !== participant.memoryGroupId ||
          current.characterId !== participant.characterId || row.evidence.reply?.chatId !== chatId ||
          !Array.isArray(records.transcript) || !Array.isArray(records.storedFacts) || !Array.isArray(records.storedEpisodes)) {
        throw Error("Missing or inconsistent recall fixture evidence");
      }
      const states = records.states;
      if (!Array.isArray(states) || states.length !== 1 ||
          states[0]?.chatId !== chatId || states[0]?.characterId !== current.characterId) {
        throw Error("Missing or mismatched persisted Chat state");
      }
      if (row.input) {
        const reply = row.evidence.reply;
        const narrator = row.calls.find(c => c.kind === "narrator");
        const run = reply.meta?.narratorRun;
        const traceId = reply.meta?.traceId;
        // The normal send path stamps one traceId on both persisted rows.
        // Matching text anywhere in history cannot establish this exchange.
        const exchange = traceId ? records.transcript.filter(m => m.traceId === traceId) : [];
        const player = exchange.find(m => m.role === "user");
        const assistant = exchange.find(m => m.role === "assistant");
        if (!reply.id || !traceId || reply.content !== row.visible || run?.modelId !== "xiaomi/mimo-v2.6-pro" ||
            run.lane !== "legacy_chat" || run.promptSource !== "production" || run.finishReason !== "stop" ||
            narrator?.body.model !== run.modelId ||
            (narrator.finish !== "stop" && !(adaptive && narrator.finish == null && adaptiveCaptureGap(narrator))) ||
            exchange.length !== 2 || !player?.id || player.chatId !== chatId || player.speaker !== null ||
            player.content !== row.input || assistant?.id !== reply.id || assistant.chatId !== chatId ||
            assistant.speaker !== current.characterId || assistant.content !== row.visible || player.id === assistant.id) {
          throw Error("Unconfirmed Character Chat recall turn or persisted exchange");
        }
      }
      const mask = row.evidence.recallMask;
      if (arm === "recall-off") {
        if (!mask?.emptyBeforeTurn || mask.group !== current.memoryGroupId || !mask.archiveGroup ||
            mask.archiveGroup === current.memoryGroupId ||
            !Array.isArray(mask.facts) || !Array.isArray(mask.episodes)) throw Error("Missing recall mask");
        archive ??= mask.archiveGroup;
        if (archive !== mask.archiveGroup) throw Error("Unmatched recall archive");
        for (const [key, field] of [["storedFacts", "facts"], ["storedEpisodes", "episodes"]]) {
          const expected = (previous?.evidence.records[key] ?? []).map(r => r.id).sort();
          if (!isDeepStrictEqual([...mask[field]].sort(), expected)) throw Error("Mask does not match prior snapshot");
        }
        if (row.input) {
          const trace = states[0]?.lastMemoryTrace;
          if (!Array.isArray(trace?.retrievedDetail) || trace.retrievedDetail.length ||
              !Array.isArray(trace.retrievedFacts) || trace.retrievedFacts.length ||
              !Array.isArray(trace.retrievedEpisodes) || trace.retrievedEpisodes.length) throw Error("Recall mask leaked or missing trace");
        }
      } else if (mask) throw Error("Memory-on arm was masked");
      previous = row;
    }
  }
  if (groups.has(archive)) throw Error("Recall archive reused as an active scope");
}

// Before asking the player model for its next turn check the actual saved
// reply, provenance, accepted history, and the ablation proof so far. Unlike
// the fixed tea test, there is no expectation that the lines match across arms.
export function verifyAdaptiveTurn(scene, rows, reference = rows[0]) {
  if (scene.id !== "mimo-adaptive" || scene.adaptiveMaxTurns !== 6 ||
      !rows.length || rows.length > scene.adaptiveMaxTurns ||
      !["vesper", "recall-off"].includes(rows[0].arm) ||
      rows.some((row, index) => row.id !== scene.id || row.arm !== rows[0].arm ||
        row.index !== index || row.operation !== "send" || typeof row.input !== "string" ||
        !row.input.trim() || Buffer.byteLength(row.input) > 1000)) throw Error("Invalid adaptive turns");
  verifyRecallEvidence(rows, true);
  const text = m => typeof m?.content === "string" ? m.content : m?.content?.map(p => p.text).join("") ?? "";
  for (const [index, row] of rows.entries()) {
    const narrators = row.calls.filter(c => c.kind === "narrator");
    const wire = narrators[0]?.body;
    if (narrators.length !== 1 || wire?.stream !== true ||
        row.calls.some(c => c.error || (!acceptedAdaptiveAttribution(c) && !adaptiveCaptureGap(c))) ||
        !row.visible?.trim() || row.visible !== row.evidence.accepted ||
        row.evidence.reply?.meta?.stopped || rows.slice(0,index).some(r => r.evidence.reply.id === row.evidence.reply.id)) {
      throw Error("Unconfirmed adaptive request or reply");
    }
    const system = wire.messages.filter(m => m.role === "system").map(text).join("\n");
    const history = wire.messages.filter(m => m.role !== "system");
    if (!system.includes(scene.sheet) || !system.includes(instruction) ||
        history.length !== index * 2 + 1 || rows.slice(0, index + 1).some((r,n) =>
          history[n*2]?.role !== "user" || !text(history[n*2]).includes(r.input) ||
          (n < index && (history[n*2+1]?.role !== "assistant" || text(history[n*2+1]) !== r.visible)))) {
      throw Error("Missing character, premise or accepted adaptive history");
    }
  }
  // Verify non-message wire settings and routes against the reference turn
  // before another paid request. Histories necessarily diverge.
  const settings = row => {
    const narrator = row.calls.find(c => c.kind === "narrator");
    const { messages, ...rest } = narrator.body;
    return { rest, provider: isSmallPilotTextRoute(narrator) ? narrator.pin.provider : narrator.provider,
      reportedModel: isSmallPilotTextRoute(narrator) ? narrator.pin.model : narrator.reportedModel };
  };
  if (rows.some(r => !isDeepStrictEqual(settings(r), settings(reference)))) throw Error("Unmatched adaptive narrator settings");
}

export function verifyAdaptivePair(scene, rows) {
  const arms = ["vesper", "recall-off"];
  if (rows.some(r => !arms.includes(r.arm))) throw Error("Unknown adaptive arm");
  for (const arm of arms) verifyAdaptiveTurn(scene, rows.filter(r => r.arm === arm), rows[0]);
  verifyRecallEvidence(rows, true);
}
