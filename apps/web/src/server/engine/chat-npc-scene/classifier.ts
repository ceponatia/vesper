import { z } from "zod";
import type { DiagnosticSink, NpcSceneDigest } from "@/contracts";
import type { AgentRunDescription } from "@/contracts/turns/agent-failure";
import { agentModelId, generateChecked, withGenerateTimeout, type AgentTelemetry } from "../../ai";
import type { NpcSceneDecisionPayload } from "./payload";
import { CHAT_NPC_SCENE_DECISION_MAX_OUTPUT_TOKENS, CHAT_NPC_SCENE_DECISION_TIMEOUT_MS } from "../constants";
import { buildChatNpcSceneDecisionPrompt, CHAT_NPC_SCENE_DECISION_SYSTEM } from "../prompts/chat-npc-scene-decision";

/** The classifier-output schema version the envelope records (`NpcSceneDecisionOutputV1`). */
export const NPC_SCENE_DECISION_SCHEMA_VERSION = 1;

/** The one leg id every diagnostic/telemetry row of the classifier call files under. */
const CLASSIFY_LEG_ID = "npc_scene_decision.classify";

/** The envelope-level degradation code. */
export const NPC_SCENE_DECISION_DEGRADED = "npc_scene_decision.degraded";

// ---------------------------------------------------------------------------
// The classifier call
// ---------------------------------------------------------------------------

export interface NpcSceneClassifierResult {
  /** The raw model value — judged ONLY by `parseNpcSceneDecisionOutput`. */
  readonly raw: unknown;
  readonly degraded: boolean;
  readonly timedOut: boolean;
  readonly latencyMs: number;
  readonly model: string;
  /**
   * What the call actually spent, when the provider reported it — the figures
   * the shadow measurement's cost gate is stated in. Absent means unmeasured
   * (a timeout, a provider that reported nothing), never free.
   */
  readonly inputTokens?: number;
  readonly outputTokens?: number;
  readonly costUsd?: number;
}

/**
 * The transport schema `generateChecked` parses with: any JSON object. LOOSE
 * ON PURPOSE — the per-digest ref schemas are `z.custom` closures a rendered
 * JSON Schema cannot express, and the slot-independent contract parser
 * (`parseNpcSceneDecisionOutput`) is the ONE judge of shape: a schema strict
 * enough to reject a malformed slot here would erase its valid sibling and
 * launder "malformed" into "degraded", which the durable slot trace forbids.
 * The closed schema reaches the model through the system prompt instead.
 */
const classifierTransportSchema = z.record(z.string(), z.unknown());

/** Inspector activity line for a clean run — mirrors the other structured legs. */
function describeNpcSceneDecision(value: Record<string, unknown>): AgentRunDescription {
  const movement = value.movement !== null && value.movement !== undefined;
  const contact = value.contact !== null && value.contact !== undefined;
  const summary =
    movement || contact
      ? [movement ? "movement proposal" : "", contact ? "contact proposal" : ""].filter(Boolean).join(" · ")
      : "no proposals";
  return { summary, details: [] };
}

/**
 * Launch the ONE classifier call — the `runChatPulse` recipe (reasoning off,
 * latency-sorted routing, no repair, temperature 0) under the leg's OWN hard
 * timeout (`CHAT_NPC_SCENE_DECISION_TIMEOUT_MS`, explicitly not the pulse's
 * temporary diagnostic ceiling). The returned promise NEVER rejects: every
 * failure shape — timeout, provider error, unparseable text — resolves as
 * `degraded`, which the finish half records as a durable tombstone. The
 * controller is aborted only by the timeout, so `signal.aborted` IS the
 * timed-out flag the envelope telemetry stores.
 */
export function launchNpcSceneClassifier(input: {
  readonly chatId: string;
  readonly assistantMessageId: string;
  /** The exchange trace (#637) this leg ran under, when the caller has one. */
  readonly traceId?: string;
  readonly digest: NpcSceneDigest;
  readonly reply: string;
  readonly sink?: DiagnosticSink;
}): Promise<NpcSceneClassifierResult> {
  const controller = new AbortController();
  const modelId = agentModelId();
  const prompt = buildChatNpcSceneDecisionPrompt({ digest: input.digest, reply: input.reply });
  const telemetry: Partial<AgentTelemetry> = {
    legId: CLASSIFY_LEG_ID,
    chatId: input.chatId,
    messageId: input.assistantMessageId,
    traceId: input.traceId,
    modelId,
    promptChars: CHAT_NPC_SCENE_DECISION_SYSTEM.length + prompt.length,
    maxOutputTokens: CHAT_NPC_SCENE_DECISION_MAX_OUTPUT_TOKENS,
  };
  const startedAt = Date.now();
  const work = generateChecked<Record<string, unknown>>({
    schema: classifierTransportSchema,
    system: CHAT_NPC_SCENE_DECISION_SYSTEM,
    prompt,
    modelId,
    temperature: 0,
    maxOutputTokens: CHAT_NPC_SCENE_DECISION_MAX_OUTPUT_TOKENS,
    code: CLASSIFY_LEG_ID,
    ...(input.sink === undefined ? {} : { sink: input.sink }),
    signal: controller.signal,
    disableReasoning: true,
    lowLatencyRouting: true,
    repair: false,
    degradeSeverity: "warn",
    // The cost gate this leg is measured against is stated in tokens and
    // dollars, so the call asks OpenRouter to price itself rather than leaving
    // the envelope to estimate from a model id.
    usageAccounting: true,
    telemetry,
  });
  return withGenerateTimeout(
    work,
    controller,
    CHAT_NPC_SCENE_DECISION_TIMEOUT_MS,
    `${CLASSIFY_LEG_ID}.timeout`,
    input.sink,
    telemetry,
    describeNpcSceneDecision,
  ).then((result) => ({
    raw: result.value,
    degraded: result.degraded || result.value === null,
    timedOut: controller.signal.aborted,
    latencyMs: Math.max(0, Date.now() - startedAt),
    model: modelId,
    ...(result.usage === undefined
      ? {}
      : { inputTokens: result.usage.inputTokens, outputTokens: result.usage.outputTokens }),
    ...(result.costUsd === undefined ? {} : { costUsd: result.costUsd }),
  }));
}

/**
 * The envelope's telemetry for one classifier outcome, with the spend figures
 * the cost gate reads.
 *
 * Every spend field is OMITTED when unknown rather than defaulted to zero: the
 * gate treats them as measurements, and a zero would report an unmeasured call
 * as a free one. Each is also checked against the payload schema's own bounds
 * (non-negative; whole-number counts) before it is recorded, because the payload
 * is inserted WITHOUT a runtime parse — a figure the schema would refuse sails
 * into the column and then degrades the WHOLE payload on every later read.
 *
 * `settleWaitMs` is what the finish half actually blocked on the classifier
 * promise, which is the added-settle-latency figure; `latencyMs` measures the
 * call, and a call that finished during settlement cost the exchange nothing.
 */
export function npcSceneDecisionTelemetry(
  result: NpcSceneClassifierResult,
  settleWaitMs: number,
): NpcSceneDecisionPayload["telemetry"] {
  const count = (value: number | undefined): number | undefined =>
    value !== undefined && Number.isInteger(value) && value >= 0 ? value : undefined;
  const inputTokens = count(result.inputTokens);
  const outputTokens = count(result.outputTokens);
  const costUsd =
    result.costUsd !== undefined && Number.isFinite(result.costUsd) && result.costUsd >= 0
      ? result.costUsd
      : undefined;
  return {
    model: result.model,
    latencyMs: result.latencyMs,
    timedOut: result.timedOut,
    ...(inputTokens === undefined ? {} : { inputTokens }),
    ...(outputTokens === undefined ? {} : { outputTokens }),
    ...(costUsd === undefined ? {} : { costUsd }),
    settleWaitMs: Math.max(0, settleWaitMs),
  };
}
