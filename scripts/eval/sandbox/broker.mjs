// The eval sandbox's credential broker (#703). See ./README.md.
//
// Trusted code: it runs in the launcher's process, OUTSIDE the sandbox, and is the
// only holder of a provider credential during a run. A sandboxed process reaches it
// through one Unix socket and can ask for exactly the requests listed in PROVIDERS;
// the broker strips whatever authorization the request carried, attaches the real
// token, and forwards to the fixed upstream. Nothing the sandbox sends can name an
// upstream, add a route, or read the token back.
import { isDeepStrictEqual } from "node:util";
import http from "node:http";
import https from "node:https";
import { pipeline } from "node:stream";
import zlib from "node:zlib";

/**
 * Every upstream the broker can reach and the only requests it forwards there. A run
 * grants a subset by name (`--provider`); the table itself is fixed here so the code
 * under test cannot widen it.
 */
export const PROVIDERS = Object.freeze({
  featherless: Object.freeze({
    origin: "https://api.featherless.ai",
    tokenEnv: "FEATHERLESS_API_TOKEN",
    routes: Object.freeze([
      Object.freeze({ method: "POST", path: /^\/v1\/chat\/completions$/ }),
      // The field probe's model-detail read: `/v1/models/<org>/<name>`.
      Object.freeze({ method: "GET", path: /^\/v1\/models\/[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+)?$/ }),
    ]),
  }),
  "chat-diagnostic": Object.freeze({
    origin: "https://openrouter.ai",
    tokenEnv: "VESPER_DIAGNOSTIC_API_KEY",
    routes: Object.freeze([Object.freeze({ method: "POST", path: /^\/api\/v1\/(?:chat\/completions|embeddings)$/ })]),
  }),
  openrouter: Object.freeze({
    origin: "https://openrouter.ai",
    tokenEnv: "OPENROUTER_API_KEY",
    routes: Object.freeze([Object.freeze({ method: "POST", path: /^\/api\/v1\/chat\/completions$/ })]),
  }),
});

// Both previous D-535 attempts stopped on response attribution gaps.
// The owner separately approved exactly one third synthetic pilot under the
// original aggregate $1 limit. Prior reservations plus this plan's cap are
// $0.919042; neither consumed target nor a further repeat is authorized.
const reviewedPlans = Object.freeze([{
  revision: "c74924f543aa9459984a5c96caf35e6b9d61bd4a",
  routes: [
    {
      role: "narrator",
      pin: { model: "xiaomi/mimo-v2.6-pro", revision: "xiaomi/mimo-v2.6-pro-20260921",
        provider: "DeepInfra", endpoint: "deepinfra/fp8", uniqueEndpoint: true, safetyRetention: false },
      routing: { only: ["deepinfra/fp8"], order: ["deepinfra/fp8"], allow_fallbacks: false,
        require_parameters: true, zdr: true, data_collection: "deny",
        max_price: { prompt: 0.387, completion: 0.783, request: 0 } },
      attributionMode: "d535-text-canonical",
    },
    {
      role: "agent",
      pin: { model: "deepseek/deepseek-v4.1-flash", revision: "deepseek/deepseek-v4.1-flash-20260910",
        provider: "DeepInfra", endpoint: "deepinfra/fp8", uniqueEndpoint: true, safetyRetention: false },
      routing: { only: ["deepinfra/fp8"], order: ["deepinfra/fp8"], allow_fallbacks: false,
        require_parameters: true, zdr: true, data_collection: "deny",
        max_price: { prompt: 0.14, completion: 0.42, request: 0 } },
      attributionMode: "d535-text-canonical",
    },
    {
      role: "embedding",
      pin: { model: "openai/text-embedding-3-small", revision: null, provider: "Azure",
        endpoint: "azure", uniqueEndpoint: true, safetyRetention: false },
      routing: { only: ["azure"], order: ["azure"], allow_fallbacks: false,
        require_parameters: true, zdr: true, data_collection: "deny",
        max_price: { prompt: 0.02, completion: 0, request: 0 } },
      attributionMode: "d535-embedding-alias",
    },
  ],
  scene: "mimo-adaptive",
  budget: {
    profile: "d535-small-synthetic-pilot", capMicro: 900000,
    roleRatesMicroPerMillion: [[387000, 783000], [140000, 420000], [20000, 0]],
    inputReservation: "2 * request UTF-8 bytes + 4096 tokens (conservative allowance, not a tokenizer guarantee)",
    outputReservation: "2 * max_tokens + 256 tokens for chat, zero for embeddings",
    keyLimitMaxMicro: 900000, authorizedMaximumMicro: 1000000,
  },
  maxRequests: 96,
}]);

// D-535 policy is distinct from an approved plan. Keep the scope explicit
// and prices revision-reviewed. All candidates offered ZDR on 2026-12-30;
// no general permission for non-ZDR providers or other scenes follows.
const smallPilotApproval = "synthetic-d535-reviewed-zdr-no-logging-capped-key";
const smallPilotPins = Object.freeze([
  { model: "xiaomi/mimo-v2.6-pro", revision: "xiaomi/mimo-v2.6-pro-20260921", provider: "DeepInfra",
    endpoint: "deepinfra/fp8", uniqueEndpoint: true, safetyRetention: false },
  { model: "deepseek/deepseek-v4.1-flash", revision: "deepseek/deepseek-v4.1-flash-20260910", provider: "DeepInfra",
    endpoint: "deepinfra/fp8", uniqueEndpoint: true, safetyRetention: false },
  { model: "openai/text-embedding-3-small", revision: null, provider: "Azure",
    endpoint: "azure", uniqueEndpoint: true, safetyRetention: false },
]);
// Microdollars per million tokens. No cache discount assumed. Price limits
// in the provider object are USD per million tokens, not per-token dollars.
const smallPilotRates = Object.freeze([[387000, 783000], [140000, 420000], [20000, 0]].map(Object.freeze));
const bodyCeilings = [65536, 32768, 16384];

function smallPilot(env) {
  if (env.PROBE_APPROVAL !== smallPilotApproval) return false;
  if (env.PROBE_SCENE !== "mimo-adaptive" || env.PROBE_KNOWN !== "no" ||
      env.PROBE_MODEL !== smallPilotPins[0].model) throw Error("Small pilot approval is D-535 only");
  return true;
}

const positive = value => {
  if (!/^[1-9]\d{0,8}$/.test(value ?? "")) throw Error("Invalid diagnostic budget");
  return Number(value);
};

export function diagnosticBudget(env) {
  if (!smallPilot(env)) return {
    profile: "strict-manual", capMicro: positive(env.PROBE_CAP_MICRO),
    roleReservationsMicro: [env.PROBE_NARRATOR_MICRO, env.PROBE_AGENT_MICRO, env.PROBE_EMBED_MICRO].map(positive),
  };
  // Leave headroom under the $1 authorization. A key's credit limit alone
  // may overshoot due to in-flight requests. Reserve conservatively from
  // request bytes; never refund reservations. The actual all-in legal rate
  // and scope still require independent review prior to activation.
  const capMicro = env.PROBE_CAP_MICRO === undefined ? 900000 : positive(env.PROBE_CAP_MICRO);
  if (capMicro > 900000 || [env.PROBE_NARRATOR_MICRO, env.PROBE_AGENT_MICRO, env.PROBE_EMBED_MICRO]
      .some(v => v !== undefined)) throw Error("Small pilot uses automatic reservations and a maximum $0.90 broker cap");
  return {
    profile: "d535-small-synthetic-pilot", capMicro, roleRatesMicroPerMillion: smallPilotRates,
    inputReservation: "2 * request UTF-8 bytes + 4096 tokens (conservative allowance, not a tokenizer guarantee)",
    outputReservation: "2 * max_tokens + 256 tokens for chat, zero for embeddings",
    keyLimitMaxMicro: 900000, authorizedMaximumMicro: 1000000,
  };
}

// Explicitly limited exception: embeddings document the model alias, but
// not serving provider/revision. A candidate's requested leaf is not
// attribution. Nothing here grants a call or bypasses response contradictions.
export function isSmallPilotEmbeddingRoute(call) {
  const pin = smallPilotPins[2];
  return call?.kind === "embedding" && call?.attributionMode === "d535-embedding-alias" &&
    isDeepStrictEqual(call.pin, pin) && call.body?.model === pin.model &&
    isDeepStrictEqual(call.body.provider, pilotRouting(pin, 2));
}

// Canonical model identity without a serving revision is admissible only in
// these two synthetic text routes, never an arbitrary pinned chat model.
export function isSmallPilotTextRoute(call) {
  const role = call?.kind === "narrator" ? 0 : call?.kind === "agent" ? 1 : -1;
  if (role < 0 || call.attributionMode !== "d535-text-canonical") return false;
  const pin = smallPilotPins[role];
  return isDeepStrictEqual(call.pin, pin) && call.body?.model === pin.model &&
    call.body.service_tier === "default" &&
    (role === 0 ? call.body.stream === true : call.body.stream === false || call.body.stream === undefined) &&
    isDeepStrictEqual(call.body.provider, pilotRouting(pin, role));
}

// Bound the shape as well as bytes: no image/audio, tool calls, arbitrary
// provider options, or separate unbounded reasoning token budget.
function validPilotPayload(payload, role) {
  if (role === 2) return Object.keys(payload).every(k => ["model", "provider", "input", "encoding_format", "dimensions"].includes(k)) &&
    payload.input.length > 0 &&
    (payload.encoding_format === undefined || payload.encoding_format === "float") &&
    (payload.dimensions === undefined || payload.dimensions === 1536);
  const plain = part => part && part.type === "text" && typeof part.text === "string" &&
    Object.keys(part).every(k => ["type", "text"].includes(k));
  const reasoning = payload.reasoning;
  return payload.input === undefined && payload.encoding_format === undefined && payload.dimensions === undefined &&
    (role === 0 ? payload.stream === true : payload.stream === false || payload.stream === undefined) &&
    (role === 0 || payload.stream_options === undefined) &&
    payload.messages.length > 0 && payload.messages.every(m => m && ["system", "user", "assistant"].includes(m.role) &&
      Object.keys(m).every(k => ["role", "content"].includes(k)) &&
      (typeof m.content === "string" || Array.isArray(m.content) && m.content.every(plain))) &&
    (reasoning === undefined || (reasoning && typeof reasoning === "object" && !Array.isArray(reasoning) &&
      Object.keys(reasoning).every(k => ["effort", "enabled", "exclude", "max_tokens"].includes(k)) &&
      (reasoning.effort === undefined || ["none", "minimal", "low", "medium", "high", "xhigh", "max"].includes(reasoning.effort)) &&
      (reasoning.enabled === undefined || typeof reasoning.enabled === "boolean") &&
      (reasoning.exclude === undefined || typeof reasoning.exclude === "boolean") &&
      (reasoning.max_tokens === undefined || Number.isInteger(reasoning.max_tokens) &&
        reasoning.max_tokens >= 0 && reasoning.max_tokens <= payload.max_tokens)));
}

// A conservative allowance for text tokenization, hidden framing and reasoning
// rounding. This is still an estimate, not proof of the vendor's billed bound.
export function pilotTokenAllowance(bodyLength, maxTokens, embedding) {
  return { input: 2 * bodyLength + 4096, output: embedding ? 0 : 2 * maxTokens + 256 };
}

function pilotRouting(pin, role) {
  return {
    only: [pin.endpoint], order: [pin.endpoint], allow_fallbacks: false,
    require_parameters: true, zdr: true, data_collection: "deny",
    max_price: { prompt: smallPilotRates[role][0] / 1e6, completion: smallPilotRates[role][1] / 1e6, request: 0 },
  };
}

export function requireApprovedDiagnostic(env) {
  const plan = { revision: env.PROBE_REVISION, routes: diagnosticRoutes(env) };
  if (["benchmark", "tea-recall", "mimo-adaptive"].includes(env.PROBE_SCENE)) plan.scene = env.PROBE_SCENE;
  if (smallPilot(env)) {
    plan.budget = diagnosticBudget(env);
    plan.maxRequests = positive(env.PROBE_REQUESTS);
    if (plan.maxRequests > 100) throw Error("Invalid small pilot request limit");
  }
  if (!reviewedPlans.some(approved => isDeepStrictEqual(approved, plan))) {
    throw Error("No reviewed diagnostic route plan for this revision");
  }
}

export function diagnosticRoutes(env) {
  const pilot = smallPilot(env);
  const roles = ["narrator", "agent", "embedding"];
  const models = [env.PROBE_MODEL, "deepseek/deepseek-v4.1-flash", "openai/text-embedding-3-small"];
  return roles.map((role, i) => {
    let pin;
    try {
      pin = JSON.parse(env["PROBE_" + role.toUpperCase() + "_ROUTE"]);
    } catch {
      throw Error("Missing diagnostic pin for " + role);
    }
    if (pilot) {
      if (!isDeepStrictEqual(pin, smallPilotPins[i])) throw Error("Invalid D-535 candidate route");
      return { role, pin, routing: pilotRouting(pin, i),
        attributionMode: role === "embedding" ? "d535-embedding-alias" : "d535-text-canonical" };
    }
    if (pin?.model !== models[i] || pin?.uniqueEndpoint !== true || pin.safetyRetention !== false ||
        typeof pin.provider !== "string" || !/^[a-z0-9][a-z0-9 ._-]{0,79}$/i.test(pin.provider) ||
        typeof pin.endpoint !== "string" || !/^[a-z0-9-]+(?:\/[a-z0-9._-]+)+$/.test(pin.endpoint) ||
        !/^[a-z0-9._-]+\/[a-z0-9._-]+$/i.test(pin.revision ?? "")) {
      throw Error("Invalid diagnostic pin for " + role);
    }
    return { role, pin, routing: {
      only: [pin.endpoint], order: [pin.endpoint], allow_fallbacks: false,
      require_parameters: true, zdr: true, data_collection: "deny",
    } };
  });
}

// Narration uses streamText, helpers use generateText (the SDK omits stream).
// A shared slug cannot identify the role alone. Never trust a caller's role tag.
export function diagnosticRoute(routes, path, payload) {
  const [narrator, agent, embedding] = routes;
  const shared = narrator.pin.model === agent.pin.model;
  if (path === "/api/v1/embeddings") {
    if (shared && (payload?.messages !== undefined || payload?.stream !== undefined || payload?.stream_options !== undefined)) return null;
    return payload?.model === embedding.pin.model ? embedding : null;
  }
  if (path !== "/api/v1/chat/completions") return null;
  if (!shared) return [narrator, agent].find(r => r.pin.model === payload?.model);
  if (payload?.model !== narrator.pin.model || payload.input !== undefined) return null;
  if (payload.stream === true) return narrator;
  if ((payload.stream === false || payload.stream === undefined) && payload.stream_options === undefined) return agent;
  return null;
}

// Separate opt-in grant. The trusted launcher reserves the operator's verified
// all-in worst case BEFORE forwarding, including failures and concurrent calls.
// No response can refund that reservation. The dedicated key must also carry
// the approved ceiling. Never substitute an ordinary account key.
export function diagnosticPolicy(env, maxRequests) {
  const model = env.PROBE_MODEL;
  const pilot = smallPilot(env);
  if ((!pilot && env.PROBE_APPROVAL !== "synthetic-only-reviewed-zdr-no-logging-capped-key") ||
      !/^[a-z0-9._-]+\/[a-z0-9._-]+$/i.test(model ?? "") ||
      model === "openai/text-embedding-3-small" ||
      !Number.isInteger(maxRequests) || maxRequests < 1 || maxRequests > 100) {
    throw Error("Missing diagnostic authorization, model or request ceiling");
  }
  if (pilot && positive(env.PROBE_REQUESTS) !== maxRequests) {
    throw Error("Small pilot request count must match approved plan");
  }
  const routes = diagnosticRoutes(env);
  const budget = diagnosticBudget(env);
  const limits = budget.roleReservationsMicro;
  if (model === routes[1].pin.model) {
    if (env.PROBE_SCENE !== "benchmark" || env.PROBE_KNOWN !== "no" ||
        !isDeepStrictEqual(routes[0].pin, routes[1].pin)) {
      throw Error("A shared narrator and helper require the same benchmark pin");
    }
    // Streaming is client-controlled. It must never buy a cheaper reservation.
    const ceiling = Math.max(limits[0], limits[1]);
    limits[0] = ceiling;
    limits[1] = ceiling;
  }
  let remaining = budget.capMicro;
  let calls = maxRequests;
  return (path, body) => {
    const payload = JSON.parse(body.toString("utf8"));
    const selected = diagnosticRoute(routes, path, payload);
    if (!selected) throw Error("Unapproved diagnostic request");
    const role = routes.indexOf(selected);
    const embedding = selected.role === "embedding";
    if (body.length > bodyCeilings[role] ||
        !isDeepStrictEqual(payload.provider, selected.routing) ||
        payload.service_tier !== (embedding ? undefined : "default") ||
        Object.keys(payload).some(k => ![
          "model", "provider", "service_tier", "input", "encoding_format", "dimensions", "messages", "temperature",
          "max_tokens", "stream", "stream_options", "response_format", "top_p", "top_k",
          "frequency_penalty", "presence_penalty", "repetition_penalty", "min_p", "top_a",
          "seed", "stop", "reasoning", "usage", "include_reasoning", "logit_bias",
        ].includes(k)) ||
        (embedding ? !Array.isArray(payload.input) || !payload.input.every(x => typeof x === "string")
          : !Array.isArray(payload.messages) || !Number.isInteger(payload.max_tokens) ||
            payload.max_tokens < 1 || payload.max_tokens > (role === 0 ? 1024 : 600)) ||
        (pilot && !validPilotPayload(payload, role))) {
      throw Error("Unapproved diagnostic request");
    }
    const allowance = pilot ? pilotTokenAllowance(body.length, payload.max_tokens, embedding) : null;
    const reservation = pilot
      ? Math.ceil((allowance.input * smallPilotRates[role][0] + allowance.output * smallPilotRates[role][1]) / 1e6)
      : limits[role];
    if (calls < 1 || remaining < reservation) throw Error("Diagnostic budget exhausted");
    calls--;
    remaining -= reservation;
    return reservation;
  };
}

/** Request headers worth keeping. Everything else — authorization and cookies included — is dropped. */
const FORWARD_REQUEST_HEADERS = ["accept", "content-type", "user-agent", "http-referer", "x-title"];
/** Response headers never relayed: hop-by-hop framing (re-done locally), cookies, and encodings the broker decodes. */
const DROP_RESPONSE_HEADERS = new Set([
  "connection",
  "content-encoding",
  "content-length",
  "keep-alive",
  "proxy-authenticate",
  "set-cookie",
  "trailer",
  "transfer-encoding",
  "upgrade",
]);
const MAX_REQUEST_BYTES = 8 * 1024 * 1024;
const UPSTREAM_TIMEOUT_MS = 15 * 60 * 1000;

function decoderFor(encoding) {
  switch ((encoding ?? "identity").toLowerCase()) {
    case "gzip":
      return zlib.createGunzip();
    case "br":
      return zlib.createBrotliDecompress();
    case "deflate":
      return zlib.createInflate();
    default:
      return null;
  }
}

/**
 * The request body, or a rejection once it passes `limit`. An oversize body is drained
 * and discarded rather than cut off: destroying the request would reset the connection
 * and the caller would never see the 413.
 */
function readBody(req, limit) {
  return new Promise((resolve, reject) => {
    let chunks = [];
    let size = 0;
    req.on("data", (chunk) => {
      size += chunk.length;
      if (size > limit) chunks = [];
      else chunks.push(chunk);
    });
    req.on("end", () => (size > limit ? reject(new Error("request body too large")) : resolve(Buffer.concat(chunks))));
    req.on("error", reject);
  });
}

// Called only after the trusted route/content/cap checks. Reserve and record
// synchronously before forwarding; a rejected reservation records no request.
// Keep only numeric budget evidence and existing allowlisted request metadata.
export function admitForwardedRequest(stats, reserve, { providerName, method, upstreamPath }, body) {
  if (reserve && (!Number.isSafeInteger(stats.reservedMicro) || stats.reservedMicro < 0)) {
    throw Error("Missing trusted reservation ledger");
  }
  const reservedMicro = reserve ? reserve(upstreamPath, body) : null;
  if (reserve && (!Number.isSafeInteger(reservedMicro) || reservedMicro < 1)) {
    throw Error("Missing trusted reservation");
  }
  const record = {
    n: stats.forwarded + 1, provider: providerName, method, path: upstreamPath,
    status: null, requestBytes: body.length, responseBytes: 0, ms: 0, reservedMicro,
  };
  stats.forwarded += 1;
  if (reserve) stats.reservedMicro += reservedMicro;
  stats.requests.push(record);
  return record;
}

/**
 * Start the broker on `socketPath`.
 *
 * @param {object} options
 * @param {string} options.socketPath Unix socket to listen on.
 * @param {Map<string, string>} options.grants provider name → real token, for the providers this run may use.
 * @param {number} options.maxRequests forwarded-request cap for the whole run (the declared spend cap).
 * @param {Record<string, string>} [options.diagnosticEnv] Approved diagnostic limits.
 * @param {Record<string, string>} [options.upstreamOverrides] provider → loopback http origin; the canary test's fake upstream.
 * @returns {Promise<{ stats: object, close: () => Promise<void> }>}
 */
export async function startBroker({ socketPath, grants, maxRequests, upstreamOverrides = {}, diagnosticEnv = {} }) {
  if (grants.has("chat-diagnostic")) requireApprovedDiagnostic(diagnosticEnv);
  const reserve = grants.has("chat-diagnostic") ? diagnosticPolicy(diagnosticEnv, maxRequests) : null;
  if (reserve && (grants.size !== 1 || Object.keys(upstreamOverrides).length)) throw Error("Diagnostic grant must be isolated");
  // Counts only. A refused request's path is chosen by the code under test, so it is
  // never recorded — a path is a channel a probe could write a secret into.
  const stats = {
    forwarded: 0,
    refused: { provider: 0, route: 0, body: 0, cap: 0 },
    upstreamErrors: 0,
    byStatus: {},
    requests: [],
    reservedMicro: reserve ? 0 : null,
  };
  const agents = { "http:": new http.Agent({ keepAlive: true }), "https:": new https.Agent({ keepAlive: true }) };

  function refuse(res, status, reason, message) {
    stats.refused[reason] += 1;
    const body = JSON.stringify({ error: { message: `vesper eval broker: ${message}`, type: "vesper_eval_broker", code: reason } });
    res.writeHead(status, {
      "content-type": "application/json",
      "content-length": Buffer.byteLength(body),
      connection: "close",
    });
    res.end(body);
  }

  async function handle(req, res) {
    const url = new URL(req.url ?? "/", "http://broker.invalid");
    const [, providerName = "", ...rest] = url.pathname.split("/");
    const upstreamPath = `/${rest.join("/")}`;
    const provider = Object.hasOwn(PROVIDERS, providerName) ? PROVIDERS[providerName] : undefined;
    const token = grants.get(providerName);
    if (provider === undefined || token === undefined) {
      refuse(res, 403, "provider", "that provider is not granted to this run");
      return;
    }
    const allowed = provider.routes.some((route) => route.method === req.method && route.path.test(upstreamPath));
    if (url.search !== "" || !allowed) {
      refuse(res, 403, "route", "that route is not on the provider's allowlist");
      return;
    }
    let body;
    try {
      body = await readBody(req, MAX_REQUEST_BYTES);
    } catch {
      refuse(res, 413, "body", `request bodies are capped at ${MAX_REQUEST_BYTES} bytes`);
      return;
    }
    // Checked and taken in one synchronous step, so concurrent requests cannot overshoot.
    if (stats.forwarded >= maxRequests) {
      refuse(res, 403, "cap", `this run's request cap (${maxRequests}) is spent`);
      return;
    }
    let record;
    try {
      if (reserve && req.headers["content-type"]?.split(";")[0] !== "application/json") throw Error();
      record = admitForwardedRequest(stats, reserve, { providerName, method: req.method, upstreamPath }, body);
    } catch {
      refuse(res, 403, "cap", "diagnostic request outside approved plan");
      return;
    }
    const startedAt = Date.now();

    const target = new URL(upstreamPath, upstreamOverrides[providerName] ?? provider.origin);
    const headers = { authorization: `Bearer ${token}`, "accept-encoding": "identity", host: target.host };
    for (const name of FORWARD_REQUEST_HEADERS) {
      const value = req.headers[name];
      if (typeof value === "string") headers[name] = value;
    }
    headers["user-agent"] ??= "vesper-eval-broker";
    if (body.length > 0) headers["content-length"] = String(body.length);

    const client = target.protocol === "https:" ? https : http;
    const upstreamReq = client.request(target, { method: req.method, headers, agent: agents[target.protocol] });
    upstreamReq.setTimeout(UPSTREAM_TIMEOUT_MS, () => upstreamReq.destroy(new Error("upstream timed out")));
    res.on("close", () => {
      if (!res.writableFinished) upstreamReq.destroy();
    });
    upstreamReq.on("response", (upstreamRes) => {
      const status = upstreamRes.statusCode ?? 502;
      record.status = status;
      stats.byStatus[status] = (stats.byStatus[status] ?? 0) + 1;
      const outHeaders = {};
      for (const [name, value] of Object.entries(upstreamRes.headers)) {
        if (value !== undefined && !DROP_RESPONSE_HEADERS.has(name)) outHeaders[name] = value;
      }
      res.writeHead(status, outHeaders);
      upstreamRes.on("data", (chunk) => {
        record.responseBytes += chunk.length;
      });
      const decoder = decoderFor(upstreamRes.headers["content-encoding"]);
      const stages = decoder === null ? [upstreamRes, res] : [upstreamRes, decoder, res];
      pipeline(stages, () => {
        record.ms = Date.now() - startedAt;
      });
    });
    upstreamReq.on("error", () => {
      record.ms = Date.now() - startedAt;
      stats.upstreamErrors += 1;
      if (res.headersSent) {
        res.destroy();
        return;
      }
      const message = JSON.stringify({ error: { message: "vesper eval broker: the upstream request failed", type: "vesper_eval_broker", code: "upstream" } });
      res.writeHead(502, { "content-type": "application/json", "content-length": Buffer.byteLength(message) });
      res.end(message);
    });
    upstreamReq.end(body);
  }

  const server = http.createServer((req, res) => {
    handle(req, res).catch(() => {
      if (!res.headersSent) res.writeHead(500);
      res.end();
    });
  });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(socketPath, () => {
      server.off("error", reject);
      resolve();
    });
  });

  return {
    stats,
    close: () =>
      new Promise((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
        for (const agent of Object.values(agents)) agent.destroy();
      }),
  };
}
