// Loaded into every Node process in the eval sandbox through `NODE_OPTIONS=--import` (#703).
// See ./README.md.
//
// A convenience, not a boundary. The sandbox has no network, so a fetch to a
// provider origin would simply fail; this routes the ones the run was granted
// through the broker's Unix socket instead, so unmodified application code — the
// AI SDK providers, a probe's own direct calls — works as it does outside. Code
// that bypasses or replaces it gains nothing: the socket is still the only way out,
// and the broker, not this file, decides what passes.
import http from "node:http";
import { Readable } from "node:stream";

const socketPath = process.env.VESPER_EVAL_BROKER_SOCKET;
/** origin → provider name, from `featherless=https://api.featherless.ai,…`. */
const providerByOrigin = new Map();
for (const entry of (process.env.VESPER_EVAL_BROKER_ORIGINS ?? "").split(",")) {
  const separator = entry.indexOf("=");
  if (separator > 0) providerByOrigin.set(entry.slice(separator + 1), entry.slice(0, separator));
}
const originalFetch = globalThis.fetch;

function requestUrl(input) {
  if (typeof input === "string") return input;
  if (input instanceof URL) return input.href;
  if (input !== null && typeof input === "object" && typeof input.url === "string") return input.url;
  return String(input);
}

function brokerFetch(provider, url, request, body) {
  const headers = {};
  request.headers.forEach((value, name) => {
    if (name !== "authorization" && name !== "host" && name !== "content-length") headers[name] = value;
  });
  // Node's own fetch sends `user-agent: node`; keep that default so the upstream sees what it would without the sandbox.
  headers["user-agent"] ??= "node";
  if (body !== undefined) headers["content-length"] = String(body.length);
  const { signal } = request;

  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(signal.reason);
      return;
    }
    const req = http.request({ socketPath, method: request.method, path: `/${provider}${url.pathname}${url.search}`, headers });
    const onAbort = () => req.destroy(signal.reason);
    signal.addEventListener("abort", onAbort, { once: true });
    req.on("response", (res) => {
      res.on("close", () => signal.removeEventListener("abort", onAbort));
      const responseHeaders = new Headers();
      for (const [name, value] of Object.entries(res.headers)) {
        if (value === undefined) continue;
        for (const item of Array.isArray(value) ? value : [value]) responseHeaders.append(name, item);
      }
      const status = res.statusCode ?? 502;
      const empty = request.method === "HEAD" || status === 204 || status === 304;
      if (empty) res.resume();
      const response = new Response(empty ? null : Readable.toWeb(res), {
        status,
        statusText: res.statusMessage ?? "",
        headers: responseHeaders,
      });
      Object.defineProperty(response, "url", { value: url.href });
      resolve(response);
    });
    req.on("error", (error) => {
      signal.removeEventListener("abort", onAbort);
      reject(signal.aborted ? signal.reason : new TypeError("fetch failed", { cause: error }));
    });
    req.end(body);
  });
}

if (socketPath !== undefined && providerByOrigin.size > 0 && typeof originalFetch === "function") {
  globalThis.fetch = async function sandboxFetch(input, init) {
    let url;
    try {
      url = new URL(requestUrl(input));
    } catch {
      return originalFetch(input, init);
    }
    const provider = providerByOrigin.get(url.origin);
    if (provider === undefined) return originalFetch(input, init);
    const request = new Request(input, init);
    const body = request.body === null ? undefined : Buffer.from(await request.arrayBuffer());
    return brokerFetch(provider, url, request, body);
  };
}
