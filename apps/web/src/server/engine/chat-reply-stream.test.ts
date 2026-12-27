import { DrizzleQueryError } from "drizzle-orm/errors";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { NarratorCompletion } from "@/server/ai";
import { log } from "../log";
import type { ExchangeStageResult, ExchangeTrace } from "./chat-exchange-trace";
import { CHAT_STREAM_OVERALL_MS } from "./constants";
import { saveReplyFailure } from "./chat-reply-store";
import { stopChatReply, streamExchange } from "./chat-reply-stream";

vi.mock("./chat-reply-store", () => ({ saveReplyFailure: vi.fn().mockResolvedValue(undefined) }));

beforeEach(() => vi.clearAllMocks());

describe("reply stream lifecycle", () => {
  it("registers Stop before consumption and settles the stopped prefix once before releasing", async () => {
    const controller = new AbortController();
    const events: string[] = [];
    const settle = vi.fn(async () => { events.push("settle"); });
    const release = vi.fn(() => { events.push("release"); });
    async function* source() {
      yield "visible prefix";
      if (controller.signal.aborted) throw new Error("aborted");
      yield " unwanted suffix";
    }
    const stream = streamExchange(source(), {
      chatId: "stopped", abortController: controller, settle, release,
      completion: () => null, modelId: "test-model",
    });
    expect(stopChatReply("missing")).toBe(false);
    expect(stopChatReply("stopped")).toBe(true);
    expect(controller.signal.aborted).toBe(true);
    expect(await stream.next()).toEqual({ value: "visible prefix", done: false });
    expect(await stream.next()).toEqual({ value: undefined, done: true });
    await stream.next();
    expect(settle).toHaveBeenCalledTimes(1);
    expect(settle).toHaveBeenCalledWith("visible prefix", true, false);
    expect(saveReplyFailure).toHaveBeenCalledWith("stopped", null, "test-model");
    expect(release).toHaveBeenCalledTimes(1);
    expect(events).toEqual(["settle", "release"]);
    expect(stopChatReply("stopped")).toBe(false);
  });

  it.each(["complete", "provider failure", "settle failure"])("keeps partial text and releases once after %s", async (outcome) => {
    const settle = vi.fn(async () => {
      if (outcome === "settle failure") throw new Error("persist failed");
    });
    const release = vi.fn();
    async function* source() {
      yield "prefix";
      if (outcome === "provider failure") throw new Error("provider failed");
    }
    const stream = streamExchange(source(), {
      chatId: outcome, abortController: new AbortController(), settle, release,
      completion: () => null, modelId: "test-model",
    });
    const tokens: string[] = [];
    for await (const token of stream) tokens.push(token);
    expect(tokens).toEqual(["prefix"]);
    expect(settle).toHaveBeenCalledTimes(1);
    expect(settle).toHaveBeenCalledWith("prefix", false, outcome !== "provider failure");
    expect(saveReplyFailure).toHaveBeenCalledWith(outcome, null, "test-model");
    expect(release).toHaveBeenCalledTimes(1);
    expect(stopChatReply(outcome)).toBe(false);
  });

  it("records an empty reply before release without settling", async () => {
    const settle = vi.fn();
    const release = vi.fn(() => {
      expect(saveReplyFailure).toHaveBeenCalledWith(
        "empty", { code: "empty_reply", detail: "" }, "test-model",
      );
    });
    async function* source(): AsyncGenerator<string> { yield* []; }
    const stream = streamExchange(source(), {
      chatId: "empty", abortController: new AbortController(), settle, release,
      completion: () => null, modelId: "test-model",
    });
    expect(await stream.next()).toEqual({ value: undefined, done: true });
    expect(settle).not.toHaveBeenCalled();
    expect(release).toHaveBeenCalledTimes(1);
    expect(stopChatReply("empty")).toBe(false);
  });
});

/**
 * The one-token `length` stub reaches the stream before its finish is known — the
 * fragment is yielded like any delta — and is then withheld from settlement exactly
 * like an empty reply, with its verdict recorded before the lock releases so the
 * client's refetch reads it and retracts what it displayed.
 */
describe("the one-token length stub", () => {
  const ASMODEUS = "DarkArtsForge/Asmodeus-24B-v3";
  const stub: NarratorCompletion = {
    provider: "featherless",
    modelId: ASMODEUS,
    finishReason: "length",
    outputTokens: 1,
    maxOutputTokens: 1024,
    rawTextLength: 1,
    visibleTextLength: 1,
    visibleTextChars: 1,
    attempts: 1,
  };

  it("streams the fragment, never settles it, and records why before releasing", async () => {
    const settle = vi.fn();
    const release = vi.fn(() => {
      expect(saveReplyFailure).toHaveBeenCalledWith(
        "stub",
        expect.objectContaining({ code: "empty_reply", cause: "length_stub" }),
        ASMODEUS,
      );
    });
    async function* source() {
      yield "I";
    }
    const stream = streamExchange(source(), {
      chatId: "stub", abortController: new AbortController(), settle, release,
      completion: () => stub, modelId: "requested-model",
    });
    const tokens: string[] = [];
    for await (const token of stream) tokens.push(token);
    expect(tokens).toEqual(["I"]);
    expect(settle).not.toHaveBeenCalled();
    expect(release).toHaveBeenCalledTimes(1);
    expect(stopChatReply("stub")).toBe(false);
  });

  it("settles a one-character reply that finished normally", async () => {
    const settle = vi.fn(async () => {});
    async function* source() {
      yield "I";
    }
    const stream = streamExchange(source(), {
      chatId: "one-char", abortController: new AbortController(), settle, release: vi.fn(),
      completion: () => ({ ...stub, finishReason: "stop" }), modelId: "requested-model",
    });
    for await (const token of stream) void token;
    expect(settle).toHaveBeenCalledWith("I", false, true);
    expect(saveReplyFailure).toHaveBeenCalledWith("one-char", null, ASMODEUS);
  });

  // Stop means "keep what I have": a partial the player stopped persists with
  // `meta.stopped` even when the generation's metadata reads as a stub.
  it("keeps a player Stop's partial whatever the metadata says", async () => {
    const controller = new AbortController();
    const settle = vi.fn(async () => {});
    async function* source() {
      yield "I";
      controller.abort();
    }
    const stream = streamExchange(source(), {
      chatId: "stub-stopped", abortController: controller, settle, release: vi.fn(),
      completion: () => stub, modelId: "requested-model",
    });
    for await (const token of stream) void token;
    expect(settle).toHaveBeenCalledWith("I", true, false);
    expect(saveReplyFailure).toHaveBeenCalledWith("stub-stopped", null, ASMODEUS);
  });
});

/**
 * The exchange trace's `narrator.stream` stage + `finish()` (#637). A fake
 * recorder (not the real `startExchangeTrace`, which would hit the database
 * through `logEvent` on `flush()`) that just captures what `streamExchange`
 * calls it with — this is a unit test of the stage/verdict WIRING, not of the
 * recorder itself (covered by `chat-exchange-trace.test.ts`) or of a live
 * exchange (covered by the pipeline's own int test).
 */
function fakeExchangeTrace(): ExchangeTrace & {
  stageEnds: { stage: string; phase: string; result?: ExchangeStageResult }[];
  records: { stage: string; phase: string; status?: string; reason?: string }[];
  finishes: { kind: string; failureCode?: string }[];
  flushCount: number;
} {
  const stageEnds: { stage: string; phase: string; result?: ExchangeStageResult }[] = [];
  const records: { stage: string; phase: string; status?: string; reason?: string }[] = [];
  const finishes: { kind: string; failureCode?: string }[] = [];
  const self = {
    traceId: "trace_test",
    stageEnds,
    records,
    finishes,
    flushCount: 0,
    annotate: () => {},
    begin: (stage: string, phase: string) => ({
      end: (result?: ExchangeStageResult) => stageEnds.push({ stage, phase, result }),
    }),
    record: (event: { stage: string; phase: string; status?: string; reason?: string }) => records.push(event),
    time: async <T>(_stage: string, _phase: string, fn: () => Promise<T>) => fn(),
    coverage: () => {},
    diagnostics: () => {},
    finish: (f: { kind: string; failureCode?: string }) => finishes.push(f),
    flush: () => {
      self.flushCount += 1;
    },
  };
  return self;
}

describe("the exchange trace's narrator.stream stage and finish() verdict", () => {
  it("records success + finish ok on a clean completion", async () => {
    const trace = fakeExchangeTrace();
    const settle = vi.fn(async () => {});
    async function* source() {
      yield "a clean reply";
    }
    const stream = streamExchange(source(), {
      chatId: "clean", abortController: new AbortController(), settle, release: vi.fn(),
      completion: () => null, modelId: "test-model", exchangeTrace: trace,
    });
    for await (const token of stream) void token;
    expect(trace.stageEnds).toHaveLength(1);
    expect(trace.stageEnds[0]?.stage).toBe("narrator.stream");
    expect(trace.stageEnds[0]?.result?.status).toBe("success");
    expect(trace.finishes).toEqual([{ kind: "ok" }]);
    expect(trace.flushCount).toBeGreaterThanOrEqual(1);
  });

  it("records narrator.stream failed + finish failed with the failure code on a zero-text provider error", async () => {
    const trace = fakeExchangeTrace();
    const settle = vi.fn(async () => {});
    async function* source(): AsyncGenerator<string> {
      throw new Error("provider down before any token");
    }
    const stream = streamExchange(source(), {
      chatId: "dead-on-arrival", abortController: new AbortController(), settle, release: vi.fn(),
      completion: () => null, modelId: "test-model", exchangeTrace: trace,
    });
    for await (const token of stream) void token;
    expect(settle).not.toHaveBeenCalled();
    expect(trace.stageEnds).toHaveLength(1);
    expect(trace.stageEnds[0]?.stage).toBe("narrator.stream");
    expect(trace.stageEnds[0]?.result?.status).toBe("failed");
    expect(trace.stageEnds[0]?.result?.reason).toBe("unknown");
    expect(trace.finishes).toEqual([{ kind: "failed", failureCode: "unknown" }]);
    expect(trace.flushCount).toBeGreaterThanOrEqual(1);
  });

  it("records narrator.stream success/player_stop + finish stopped on a player Stop with no text kept", async () => {
    // The stage-status vocabulary is closed and has no "stopped" — a genuine
    // Stop is a clean `success` with `reason: "player_stop"` at the STAGE
    // level; the exchange-level `finish({kind:"stopped"})` is where "stopped"
    // actually lives.
    const trace = fakeExchangeTrace();
    const controller = new AbortController();
    const settle = vi.fn(async () => {});
    async function* source(): AsyncGenerator<string> {
      controller.abort();
      await Promise.resolve();
      throw new Error("aborted");
    }
    const stream = streamExchange(source(), {
      chatId: "stopped-empty", abortController: controller, settle, release: vi.fn(),
      completion: () => null, modelId: "test-model", exchangeTrace: trace,
    });
    for await (const token of stream) void token;
    expect(settle).not.toHaveBeenCalled();
    expect(trace.stageEnds[0]?.result?.status).toBe("success");
    expect(trace.stageEnds[0]?.result?.reason).toBe("player_stop");
    expect(trace.finishes).toEqual([{ kind: "stopped" }]);
  });

  it("records narrator.stream degraded/watchdog_timeout + finish stopped on an overall-timeout trip that kept text", async () => {
    // `withStreamTimeouts` hardcodes CHAT_STREAM_FIRST_TOKEN_MS/CHAT_STREAM_OVERALL_MS
    // (both tens of seconds), so this is only cheap to exercise with fake timers —
    // no new production seam needed. A source that yields once and then trickles
    // forever stands in for a provider that goes quiet mid-stream: the overall
    // watchdog trips, the kept fragment still settles, and the stage reads
    // `degraded`/`watchdog_timeout` (never `failed`) because the generation did not
    // run to its own end — see the status table in chat-reply-stream.ts.
    vi.useFakeTimers();
    try {
      const trace = fakeExchangeTrace();
      const controller = new AbortController();
      const settle = vi.fn(async () => {});
      const release = vi.fn();
      async function* source(): AsyncGenerator<string> {
        yield "kept fragment";
        // Never resolves — the provider trickles on past the overall deadline.
        await new Promise<never>(() => {});
      }
      const stream = streamExchange(source(), {
        chatId: "watchdog-overall", abortController: controller, settle, release,
        completion: () => null, modelId: "test-model", exchangeTrace: trace,
      });

      expect(await stream.next()).toEqual({ value: "kept fragment", done: false });
      const trippedNext = stream.next();
      await vi.advanceTimersByTimeAsync(CHAT_STREAM_OVERALL_MS + 5_000);
      expect(await trippedNext).toEqual({ value: undefined, done: true });

      expect(controller.signal.aborted).toBe(true);
      expect(settle).toHaveBeenCalledWith("kept fragment", true, false);
      expect(release).toHaveBeenCalledTimes(1);
      expect(trace.stageEnds).toHaveLength(1);
      expect(trace.stageEnds[0]?.stage).toBe("narrator.stream");
      expect(trace.stageEnds[0]?.result?.status).toBe("degraded");
      expect(trace.stageEnds[0]?.result?.reason).toBe("watchdog_timeout");
      expect(trace.finishes).toEqual([{ kind: "stopped" }]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("records narrator.stream degraded with the provider's own code when a mid-stream error still kept text", async () => {
    // A provider error AFTER some tokens arrived keeps the text (`failure`
    // stays null — `resolveReplyFailure` withholds a failure whenever text
    // was kept), so the exchange still finishes "ok". The STAGE must not
    // read that as a clean "success": a fallback (the partial) reached the
    // player, not a complete run.
    const trace = fakeExchangeTrace();
    const settle = vi.fn(async () => {});
    async function* source() {
      yield "partial reply";
      throw new Error("provider died mid-stream");
    }
    const stream = streamExchange(source(), {
      chatId: "mid-stream-error", abortController: new AbortController(), settle, release: vi.fn(),
      completion: () => null, modelId: "test-model", exchangeTrace: trace,
    });
    for await (const token of stream) void token;
    expect(settle).toHaveBeenCalledWith("partial reply", false, false);
    expect(trace.stageEnds[0]?.result?.status).toBe("degraded");
    expect(trace.stageEnds[0]?.result?.reason).toBe("unknown");
    expect(trace.finishes).toEqual([{ kind: "ok" }]);
  });

  it("calls attachDiagnostics before finish() even when settle never runs (no text)", async () => {
    const trace = fakeExchangeTrace();
    const attachDiagnostics = vi.fn();
    const settle = vi.fn();
    async function* source(): AsyncGenerator<string> {
      yield* [];
    }
    const stream = streamExchange(source(), {
      chatId: "no-settle", abortController: new AbortController(), settle, release: vi.fn(),
      completion: () => null, modelId: "test-model", exchangeTrace: trace, attachDiagnostics,
    });
    for await (const token of stream) void token;
    expect(settle).not.toHaveBeenCalled();
    expect(attachDiagnostics).toHaveBeenCalledTimes(1);
    expect(trace.finishes).toHaveLength(1);
  });

  it("records settle.error without logging private write parameters when settle() throws", async () => {
    const trace = fakeExchangeTrace();
    const attachDiagnostics = vi.fn();
    const settle = vi.fn(async () => {
      throw new DrizzleQueryError("insert into character_chat_messages (meta) values ($1)", ["private-activity-receipt"]);
    });
    async function* source() {
      yield "a reply settle will fail to persist";
    }
    const stream = streamExchange(source(), {
      chatId: "settle-throws", abortController: new AbortController(), settle, release: vi.fn(),
      completion: () => null, modelId: "test-model", exchangeTrace: trace, attachDiagnostics,
    });
    const logError = vi.spyOn(log, "error").mockImplementation(() => undefined);
    try {
      for await (const token of stream) void token;
      expect(logError).toHaveBeenCalledExactlyOnceWith("engine.chat", "failed to persist assistant reply", {
        error: "database query failed",
      });
    } finally {
      logError.mockRestore();
    }
    expect(settle).toHaveBeenCalledTimes(1);
    expect(trace.records).toEqual([
      { stage: "settle.error", phase: "settle", status: "failed", reason: "exception" },
    ]);
    expect(attachDiagnostics).toHaveBeenCalledTimes(1);
    // The stream itself still ran cleanly — only the persistence step failed —
    // so finish() is unaffected; `settle.error`'s own "failed" status is what
    // keeps the derived outcome from reading "ok".
    expect(trace.finishes).toEqual([{ kind: "ok" }]);
  });

  it("flushes even when the recorder is a no-op (no exchangeTrace supplied)", async () => {
    // The default-noop path (every pre-#637 call site): nothing above asserts
    // on it directly, but a throwing default would break every existing test
    // in this file — so this just pins that omitting it stays legal.
    const settle = vi.fn(async () => {});
    async function* source() {
      yield "fine";
    }
    const stream = streamExchange(source(), {
      chatId: "no-trace", abortController: new AbortController(), settle, release: vi.fn(),
      completion: () => null, modelId: "test-model",
    });
    for await (const token of stream) void token;
    expect(settle).toHaveBeenCalledWith("fine", false, true);
  });
});
