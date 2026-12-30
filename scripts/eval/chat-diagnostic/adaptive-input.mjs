// Test-only transport for a reviewed disposable Character Chat diagnostic.
// Use the launcher's already-approved output root and empty directory signals,
// like benchmark-run.mjs. Never read an operator-supplied file, use stdin in the
// sandbox, follow an operator symlink, execute text, or widen the writable bind.
import { randomBytes } from "node:crypto";
import { lstatSync, mkdirSync, opendirSync, rmdirSync } from "node:fs";
import { isAbsolute, join, parse, resolve, sep } from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { TextDecoder } from "node:util";

export const adaptiveMaxTurns = 6;
export const adaptiveMaxInputBytes = 1000;
const chunkLength = 160;
const maxEncodedLength = Math.ceil(adaptiveMaxInputBytes * 4 / 3);
const maxParts = Math.ceil(maxEncodedLength / chunkLength);
const protocol = "adaptive-turn-";
const timeoutLimit = 300_000;
const maxRootEntries = 256;
const validNonce = nonce => typeof nonce === "string" && /^[0-9a-f]{24}$/.test(nonce);
const validTurn = turn => Number.isInteger(turn) && turn >= 0 && turn < adaptiveMaxTurns;
const invalid = () => Error("Invalid adaptive turn signal");

// The launcher resolves every output component as a plain directory before it
// binds that exact root. For the host submission helper, verify the same path
// discipline. Host races that rename approved path components are outside the
// launcher's threat model; the sandbox cannot rename its own mount root.
function checkedRoot(out) {
  if (typeof out !== "string" || !isAbsolute(out) || resolve(out) !== out) throw invalid();
  const { root } = parse(out);
  let current = root;
  for (const part of out.slice(root.length).split(sep)) {
    if (!part) continue;
    current = join(current, part);
    const stat = lstatSync(current);
    if (!stat.isDirectory() || stat.isSymbolicLink()) throw invalid();
  }
  if (out === root || (lstatSync(out).mode & 0o077) !== 0) {
    throw Error("Adaptive transport requires an existing private output directory (0700)");
  }
  return out;
}

function validatedText(text) {
  if (typeof text !== "string" || !text.trim() || Buffer.byteLength(text, "utf8") > adaptiveMaxInputBytes ||
      /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\uD800-\uDFFF]/u.test(text.replace(/[\n\t]/g, ""))) {
    throw Error("Adaptive player text must be nonempty plain text within 1000 UTF-8 bytes");
  }
  return text;
}

function prefix(nonce, turn) {
  if (!validNonce(nonce) || !validTurn(turn)) throw invalid();
  return `${protocol}${nonce}-${turn}-`;
}

// Only the trusted operator calls this from outside the sandbox. All path names
// are generated here, not borrowed from a model reply/request. A send publishes
// the bounded chunks first and the commit marker last; no overwrite or rename is
// needed. A conflict never dispatches a provider request.
export function submitAdaptiveTurn(out, { nonce, turn, kind, text }) {
  const root = checkedRoot(out);
  const head = prefix(nonce, turn);
  let signals;
  if (kind === "send") {
    const encoded = Buffer.from(validatedText(text), "utf8").toString("base64url");
    const parts = encoded.match(new RegExp(`.{1,${chunkLength}}`, "g"));
    signals = [...parts.map((part, i) => `${head}part-${i}-${part}`), `${head}commit-${parts.length}`];
  } else if (["finish", "abort"].includes(kind) && text === undefined) {
    signals = [head + kind];
  } else {
    throw invalid();
  }
  const created = [];
  try {
    for (const signal of signals) {
      const file = join(root, signal);
      mkdirSync(file, { mode: 0o700 });
      created.push(file);
    }
  } catch {
    // Only attempt to remove the empty directories this call actually created.
    // Never recurse, follow links, overwrite or clean up unknown host data.
    for (const file of created.reverse()) {
      try { rmdirSync(file); } catch { /* sandbox race; leave for launcher review */ }
    }
    throw Error("Adaptive turn publication failed; stop the test");
  }
}

function readSignals(out, head) {
  const parts = new Map();
  let marker;
  const seen = [];
  const dir = opendirSync(out);
  try {
    let entry;
    let count = 0;
    while ((entry = dir.readSync())) {
      if (++count > maxRootEntries) throw invalid();
      if (!entry.name.startsWith(protocol)) continue;
      // A stale nonce or a symlink/special file is an error, not another input.
      if (!entry.name.startsWith(head) || !entry.isDirectory() || entry.isSymbolicLink()) throw invalid();
      seen.push(entry.name);
      const name = entry.name.slice(head.length);
      const match = /^part-(0|[1-9][0-9]*)-([A-Za-z0-9_-]+)$/.exec(name);
      if (match) {
        const index = Number(match[1]);
        const value = match[2];
        if (!Number.isInteger(index) || index >= maxParts || value.length > chunkLength || parts.has(index)) throw invalid();
        parts.set(index, value);
      } else {
        const commit = /^commit-([1-9][0-9]*)$/.exec(name);
        const value = name === "finish" || name === "abort" ? name : commit ? Number(commit[1]) : null;
        if (marker !== undefined || value === null ||
            (typeof value === "number" && (!Number.isInteger(value) || value > maxParts))) throw invalid();
        marker = value;
      }
    }
  } finally {
    dir.closeSync();
  }
  if (marker === undefined) return null;
  let result;
  if (typeof marker === "number") {
    if (parts.size !== marker) throw invalid();
    const ordered = Array.from({ length: marker }, (_, i) => {
      const part = parts.get(i);
      if (!part || (i < marker - 1 && part.length !== chunkLength)) throw invalid();
      return part;
    });
    const encoded = ordered.join("");
    if (encoded.length > maxEncodedLength) throw invalid();
    const bytes = Buffer.from(encoded, "base64url");
    if (bytes.toString("base64url") !== encoded || bytes.length > adaptiveMaxInputBytes) throw invalid();
    // Reject malformed UTF-8. Do not silently replace bytes or strip whitespace.
    const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
    result = { kind: "send", text: validatedText(text) };
  } else {
    if (parts.size) throw invalid();
    result = { kind: marker };
  }
  // rmdir proves these are empty directories; it never follows a replacement
  // symlink. Any failure stops before returning input to the runner.
  try {
    for (const name of seen) rmdirSync(join(out, name));
  } catch {
    throw invalid();
  }
  return result;
}

export function createAdaptiveTransport({ out, arm, maxTurns = adaptiveMaxTurns, print = console.log,
  timeoutMs = timeoutLimit, pollMs = 250 }) {
  const root = checkedRoot(out);
  if (!["vesper", "recall-off"].includes(arm) || !Number.isInteger(maxTurns) || maxTurns < 1 ||
      maxTurns > adaptiveMaxTurns || !Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > timeoutLimit ||
      !Number.isInteger(pollMs) || pollMs < 1 || pollMs > 250) throw invalid();
  let turn = 0;
  let active = false;
  let stopped = false;
  const seenReplies = new Set();
  return {
    async next({ acceptedReply } = {}) {
      if (active || stopped || turn >= maxTurns) {
        stopped = true;
        throw Error("Adaptive turn already outstanding, stopped, or capped");
      }
      if ((turn === 0 && acceptedReply != null) || (turn > 0 &&
          (typeof acceptedReply?.id !== "string" || !acceptedReply.id || seenReplies.has(acceptedReply.id) ||
           typeof acceptedReply.content !== "string" || !acceptedReply.content.trim()))) {
        stopped = true;
        throw Error("Missing or repeated prior accepted reply");
      }
      if (acceptedReply) seenReplies.add(acceptedReply.id);
      const currentTurn = turn;
      const nonce = randomBytes(12).toString("hex");
      const head = prefix(nonce, currentTurn);
      active = true;
      try {
        // Untrusted narration is display data only. Remove display/terminal
        // controls; the caller retains the exact committed text in trace evidence.
        const reply = acceptedReply?.content.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, " ") ?? null;
        print(JSON.stringify({ type: "adaptive-turn-request", arm, turn: currentTurn, nonce, reply, timeoutMs,
          maxInputBytes: adaptiveMaxInputBytes }));
        const deadline = performance.now() + timeoutMs;
        while (!stopped && performance.now() < deadline) {
          const signal = readSignals(root, head);
          if (signal) {
            if (signal.kind === "abort") throw Error("Adaptive test aborted");
            if (signal.kind === "finish") {
              if (!currentTurn) throw Error("Cannot finish before an accepted turn");
              stopped = true;
            } else {
              turn++;
            }
            return { ...signal, turn: currentTurn, nonce };
          }
          await wait(Math.min(pollMs, Math.max(1, deadline - performance.now())));
        }
        throw Error(stopped ? "Adaptive transport stopped" : "Adaptive turn timed out");
      } catch (error) {
        stopped = true;
        throw error;
      } finally {
        active = false;
      }
    },
  };
}

// Optional host-only CLI; the sandbox runner imports this module and has no
// stdin. Use the approved output path from the operator, not from model output.
// argv values are validated data; text is read only from a bounded stdin pipe.
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const args = process.argv.slice(2);
    const [out, nonce, rawTurn, kind] = args;
    if (args.length !== 4 || !/^[0-5]$/.test(rawTurn ?? "")) throw invalid();
    let text;
    if (kind === "send") {
      const chunks = [];
      let length = 0;
      for await (const chunk of process.stdin) {
        const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        length += bytes.length;
        if (length > adaptiveMaxInputBytes) throw invalid();
        chunks.push(bytes);
      }
      text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(Buffer.concat(chunks));
    }
    submitAdaptiveTurn(out, { nonce, turn: Number(rawTurn), kind, text });
    console.log("Published adaptive turn signal.");
  } catch {
    console.error("Adaptive input not published. Stop and inspect the test.");
    process.exitCode = 1;
  }
}
