import { createHash } from "node:crypto";
import { z } from "zod";
import { NPC_SCENE_EVIDENCE_MAX_CHARS, type DiagnosticSink, type SceneState } from "@/contracts";
import { parseOr } from "@/lib/parse";
import { canonicalJson } from "../chat-contact-events";

/** The boundary path a dropped or degraded row reports under. */
export const CHAT_NPC_SCENE_DECISIONS_PATH = "chat_npc_scene_decisions";

// ---------------------------------------------------------------------------
// The payload: bounded, self-contained, parsed defensively
// ---------------------------------------------------------------------------

/**
 * The payload's own version, INSIDE the blob — the column-level
 * `schema_version` speaks for the classifier output schema the decision was
 * made under; this literal speaks for the payload serialization itself, so the
 * two can move independently.
 *
 * Adding an OPTIONAL field does not move it: every stored payload still parses,
 * and a reader on an older deployment simply strips the key it does not know.
 */
export const NPC_SCENE_DECISION_PAYLOAD_VERSION = 1;

/**
 * What became of one raw output slot. "absent" and "malformed" are DIFFERENT
 * trace outcomes by ruling (no `.catch(null)`), which is exactly why the
 * envelope must record which one happened.
 */
export const npcSceneDecisionSlotOutcomes = ["absent", "malformed", "parsed"] as const;
export type NpcSceneDecisionSlotOutcome = (typeof npcSceneDecisionSlotOutcomes)[number];

/**
 * Why a candidate was dropped — the spec's diagnostics vocabulary with the
 * `npc_scene_decision.` namespace factored out. A bounded enum rather than free
 * text so the shadow-gate tallies (drop reasons per hundred replies) are a
 * GROUP BY, not a regex.
 */
export const npcSceneDecisionDropReasons = [
  "slot_malformed",
  "ref_invalid",
  "evidence_ungrounded",
  "evidence_ambiguous",
  "evidence_unasserted",
  "evidence_misattributed",
  "evidence_incongruent",
  "chronology_ambiguous",
  "presence_conflict",
  "contact_conflict",
  "wardrobe_chronology_ambiguous",
] as const;
export type NpcSceneDecisionDropReason = (typeof npcSceneDecisionDropReasons)[number];

/**
 * Where an admitted, ordered action came from: the frozen deterministic ending
 * floor, a tier-2 movement proposal, a tier-2 contact proposal, or the
 * PRESENCE PRECEDENCE fold that ends an away participant's contacts before any
 * tier-2 proposal resolves.
 *
 * `presence_ending` is its own kind rather than a `floor_ending` with a detail,
 * because the floor is a prose EXTRACTOR and this is not: nothing was read, a
 * roster row said the body left, and an inspector reading "floor_ending" for it
 * would be looking for a sentence that never existed. It is authority-mode only
 * — shadow grants no presence-driven authority — so no shadow envelope carries
 * one, and widening the enum leaves every stored payload parsing as before.
 */
export const npcSceneDecisionActionKinds = ["floor_ending", "presence_ending", "movement", "contact"] as const;
export type NpcSceneDecisionActionKind = (typeof npcSceneDecisionActionKinds)[number];

/**
 * What resolution did with an admitted action. `committed` wrote state;
 * `continued` is the no-row `contact_continued` outcome; `unresolved` is the
 * resolver's silence (material unavailable, geometry unsupported); `refused` is
 * a resolver law saying no; `dropped` is a post-admission chronology/presence
 * fold removing it.
 */
export const npcSceneDecisionResolutions = [
  "committed",
  "continued",
  "unresolved",
  "refused",
  "dropped",
] as const;
export type NpcSceneDecisionResolution = (typeof npcSceneDecisionResolutions)[number];

const SUMMARY_MAX = 200;
const FIELD_MAX = 64;
const MODEL_MAX = 120;
const EVENT_REF_MAX = 200;
const MAX_ACTIONS = 24;
const MAX_DROPS = 24;
/**
 * List caps a WRITER must respect, exported for the same reason the blob cap
 * is: the payload is inserted without a runtime parse, so an over-cap list
 * would sail into the column and then fail `parseNpcSceneDecisionPayload` on
 * every later read — degrading the WHOLE payload to empty. A writer with more
 * rows than fit slices the reference list and says so in the action's detail;
 * the ledger rows themselves are the authoritative record either way.
 */
export const NPC_SCENE_DECISION_MAX_CONTACT_ROWS = 24;
export const NPC_SCENE_DECISION_MAX_ROWS_PER_ACTION = 8;
const MAX_CONTACT_ROWS = NPC_SCENE_DECISION_MAX_CONTACT_ROWS;
const MAX_ROWS_PER_ACTION = NPC_SCENE_DECISION_MAX_ROWS_PER_ACTION;
/**
 * Byte cap on one action's carried commit/intent blob (serialized).
 *
 * Exported because the WRITER has to respect it too: the payload is inserted
 * without a runtime parse, so an oversized blob would sail into the column and
 * then fail `parseNpcSceneDecisionPayload` on every later read — degrading the
 * WHOLE payload to empty. A writer that cannot fit its provenance drops the
 * blob and says so in the detail instead.
 */
export const NPC_SCENE_DECISION_COMMITTED_BLOB_MAX_BYTES = 4_096;

/**
 * Character cap on a drop record's verbatim evidence excerpt.
 *
 * It IS the classifier contract's own evidence cap, deliberately: a candidate
 * that parsed carries a quote already bounded by that number, so storing it
 * whole is always in bounds and a reviewer never reads a truncated sentence and
 * mistakes the truncation for what the model claimed.
 *
 * Exported because the WRITER must respect it, exactly as the sibling caps are:
 * the payload is inserted without a runtime parse, so an over-cap excerpt would
 * sail into the column and then fail `parseNpcSceneDecisionPayload` on every
 * later read — degrading the WHOLE payload to empty.
 */
export const NPC_SCENE_DECISION_DROP_EVIDENCE_MAX = NPC_SCENE_EVIDENCE_MAX_CHARS;

/** sha256 hex, or "" when the field genuinely has nothing to fingerprint. */
const hashOrEmptySchema = z.string().regex(/^(?:[0-9a-f]{64})?$/);

/**
 * Absolute offsets into the exact persisted reply — `[start, end)`, the same
 * convention the grounding gate returns. `end > start` because a zero-width
 * action span cannot order anything.
 */
const actionSpanSchema = z
  .object({ start: z.number().int().min(0), end: z.number().int().min(1) })
  .refine((span) => span.end > span.start, { message: "span end must be past its start" });

/** One committed ledger row, by the identity a replay re-derives. */
const contactRowRefSchema = z.object({
  eventRef: z.string().min(1).max(EVENT_REF_MAX),
  sequence: z.number().int().min(0),
});

/**
 * A verbatim JSON blob carried for provenance (the actual committed scene
 * intent or lifecycle commit — spec: the envelope stores what was COMMITTED,
 * not only the model candidates). Size-capped and never interpreted here; the
 * wiring stage's own contracts parse it.
 */
const committedBlobSchema = z.unknown().superRefine((value, ctx) => {
  let serialized: string | undefined;
  try {
    serialized = JSON.stringify(value);
  } catch {
    ctx.addIssue({ code: "custom", message: "committed blob is not serializable" });
    return;
  }
  if (serialized !== undefined && serialized.length > NPC_SCENE_DECISION_COMMITTED_BLOB_MAX_BYTES) {
    ctx.addIssue({
      code: "custom",
      message: `committed blob exceeds ${NPC_SCENE_DECISION_COMMITTED_BLOB_MAX_BYTES} bytes`,
    });
  }
});

/**
 * One NORMALIZED ordered action — the chronological record the spec makes the
 * envelope's centerpiece: floor results and tier-2 candidates sorted by
 * absolute start offset, not schema slot order.
 */
const orderedActionSchema = z.object({
  kind: z.enum(npcSceneDecisionActionKinds),
  span: actionSpanSchema,
  /** sha256 hex of the normalized grounded quote; "" when the action carries none (floor results own their vocabulary). */
  quoteHash: hashOrEmptySchema.default(""),
  /** One bounded human line for the inspector ("approach npc_0 → player, close"). */
  summary: z.string().max(SUMMARY_MAX).default(""),
  resolution: z.enum(npcSceneDecisionResolutions),
  /** Bounded resolver detail beside the enum (e.g. the refusal's reason literal). */
  detail: z.string().max(SUMMARY_MAX).default(""),
  /** The committed intent/commit, verbatim — replayable provenance. */
  committed: committedBlobSchema.optional(),
  /** The ledger rows THIS action produced (chronological contact-commit order). */
  contactRows: z.array(contactRowRefSchema).max(MAX_ROWS_PER_ACTION).default([]),
});

/** One dropped candidate and the gate that dropped it. */
const droppedCandidateSchema = z.object({
  candidate: z.enum(["movement", "contact"]),
  reason: z.enum(npcSceneDecisionDropReasons),
  /** For `evidence_incongruent`: which proposed field the evidence failed to prove. */
  field: z.string().max(FIELD_MAX).default(""),
  detail: z.string().max(SUMMARY_MAX).default(""),
  /**
   * The candidate's verbatim evidence quote, length-capped; `""` when the drop
   * has no candidate to quote at all (`slot_malformed`).
   *
   * A drop is only reviewable BESIDE the quote the model grounded it on: an
   * `evidence_misattributed` over a reply holding both a player-movement
   * sentence and a pronoun-subject NPC sentence is a correct gate if it read
   * the first and an over-strict one if it read the second, and the reason code
   * alone cannot tell those apart.
   */
  evidence: z.string().max(NPC_SCENE_DECISION_DROP_EVIDENCE_MAX).default(""),
});

/**
 * Model/latency telemetry, following the other structured legs' fields, plus the
 * SPEND figures the cost gate is expressed in.
 *
 * The spend fields are optional and absent-when-unknown rather than defaulted to
 * zero, because the gate reads them as measurements: a timed-out call and a free
 * one are different facts, and only absence tells them apart. `settleWaitMs` is
 * how long settlement actually blocked on the classifier — the added latency —
 * where `latencyMs` measures the call, which was launched before settlement and
 * may have finished inside it.
 */
const decisionTelemetrySchema = z.object({
  model: z.string().max(MODEL_MAX).default(""),
  latencyMs: z.number().min(0).default(0),
  timedOut: z.boolean().default(false),
  inputTokens: z.number().int().min(0).optional(),
  outputTokens: z.number().int().min(0).optional(),
  costUsd: z.number().min(0).optional(),
  settleWaitMs: z.number().min(0).optional(),
});

/**
 * The bounded payload. Every list is capped and every free-text field is
 * length-limited, because this blob is written once per assistant reply for the
 * life of the feature — an unbounded field here is a table that grows by prose.
 */
export const npcSceneDecisionPayloadSchema = z.object({
  version: z.literal(NPC_SCENE_DECISION_PAYLOAD_VERSION),
  /** What each raw output slot parsed to — recorded even when a sibling slot failed. */
  slots: z.object({
    movement: z.enum(npcSceneDecisionSlotOutcomes),
    contact: z.enum(npcSceneDecisionSlotOutcomes),
  }),
  /** Admitted actions in chronological (offset) order — the full ordered list, no-row continuations included. */
  actions: z.array(orderedActionSchema).max(MAX_ACTIONS).default([]),
  /** Candidates the gates dropped, with bounded reasons. */
  drops: z.array(droppedCandidateSchema).max(MAX_DROPS).default([]),
  /** Every ledger row committed under the reply event ref, in row order. */
  contactRows: z.array(contactRowRefSchema).max(MAX_CONTACT_ROWS).default([]),
  telemetry: decisionTelemetrySchema.default({ model: "", latencyMs: 0, timedOut: false }),
});

export type NpcSceneDecisionPayload = z.infer<typeof npcSceneDecisionPayloadSchema>;
export type NpcSceneDecisionAction = NpcSceneDecisionPayload["actions"][number];
export type NpcSceneDecisionDrop = NpcSceneDecisionPayload["drops"][number];

/**
 * The degraded default (docs/resilience.md §1: fallbacks are schema defaults
 * defined beside the schema). An empty payload beside a real status column is
 * still an honest tombstone — "a decision happened; its detail did not
 * survive" — which is strictly better than a throw that costs the read.
 */
export function emptyNpcSceneDecisionPayload(): NpcSceneDecisionPayload {
  return {
    version: NPC_SCENE_DECISION_PAYLOAD_VERSION,
    slots: { movement: "absent", contact: "absent" },
    actions: [],
    drops: [],
    contactRows: [],
    telemetry: { model: "", latencyMs: 0, timedOut: false },
  };
}

/** The payload's trust boundary. Malformed ⇒ the empty payload + a diagnostic, never a throw. */
export function parseNpcSceneDecisionPayload(raw: unknown, sink?: DiagnosticSink): NpcSceneDecisionPayload {
  return parseOr(
    npcSceneDecisionPayloadSchema,
    raw,
    emptyNpcSceneDecisionPayload(),
    sink,
    `${CHAT_NPC_SCENE_DECISIONS_PATH}.payload`,
  );
}

// ---------------------------------------------------------------------------
// Hashes and canonical-byte-equivalence
// ---------------------------------------------------------------------------

function sha256Hex(material: string): string {
  return createHash("sha256").update(material).digest("hex");
}

/**
 * The `reply_hash` column's value: sha256 hex over the EXACT persisted reply
 * string (utf8) — deliberately NOT canonicalized, because the decision's
 * grounding offsets index these precise bytes and a whitespace-different reply
 * is a different reply.
 */
export function chatNpcReplyHash(replyContent: string): string {
  return sha256Hex(replyContent);
}

/**
 * A scene projection fingerprint (`base_scene_hash` / `result_scene_hash`).
 * Canonicalized (sorted keys, jsonb-shaped) so the fingerprint survives the
 * column round trip: the value Postgres hands back must hash identically to
 * the value that was written, or every replay comparison would be noise.
 */
export function chatNpcSceneHash(scene: SceneState): string {
  return sha256Hex(canonicalJson(scene));
}

/**
 * The `digest_hash` column's value, over the canonical serialization of the
 * classifier digest. Typed `unknown` on purpose: the digest's shape belongs to
 * the pure foundation (step 1); this module only fingerprints it.
 */
export function chatNpcDigestHash(digest: unknown): string {
  return sha256Hex(canonicalJson(digest));
}

export const npcSceneDecisionModes = ["shadow", "authority"] as const;
export type NpcSceneDecisionMode = (typeof npcSceneDecisionModes)[number];

/** All three are durable tombstones — an empty outcome is as reusable as a commit. */
export const npcSceneDecisionStatuses = ["trigger_miss", "degraded", "evaluated"] as const;
export type NpcSceneDecisionStatus = (typeof npcSceneDecisionStatuses)[number];

/** The envelope a writer attempts — the row's semantic content, identity and clock aside. */
export interface ChatNpcSceneDecisionEnvelope {
  readonly replyHash: string;
  readonly digestHash: string;
  readonly schemaVersion: number;
  readonly mode: NpcSceneDecisionMode;
  readonly storyMinute: number;
  readonly status: NpcSceneDecisionStatus;
  readonly baseSceneHash: string;
  readonly resultSceneHash: string;
  readonly payload: NpcSceneDecisionPayload;
}

/**
 * The comparison-side view of the same content: a STORED payload is a jsonb
 * round trip this module makes no shape claims about, so equivalence takes it
 * as `unknown`. An attempted envelope satisfies this structurally.
 */
export interface ChatNpcSceneDecisionContent extends Omit<ChatNpcSceneDecisionEnvelope, "payload"> {
  readonly payload: unknown;
}

/**
 * The ONE normal form the idempotency predicate compares.
 *
 * Object keys are sorted recursively (via `canonicalJson`), so jsonb's own key
 * reordering and a writer's field order are both invisible — order-insensitive
 * where order carries no meaning. Arrays are NOT reordered: the payload's
 * `actions` list is chronological by ruling, so two envelopes disagreeing about
 * action order genuinely disagree. `id` and `createdAt` are excluded — they
 * identify the ROW, not the decision — and chat/message ids are excluded
 * because equivalence is only ever asked under one (chat, assistant) key.
 */
export function canonicalNpcSceneDecisionBytes(content: ChatNpcSceneDecisionContent): string {
  return canonicalJson({
    replyHash: content.replyHash,
    digestHash: content.digestHash,
    schemaVersion: content.schemaVersion,
    mode: content.mode,
    storyMinute: content.storyMinute,
    status: content.status,
    baseSceneHash: content.baseSceneHash,
    resultSceneHash: content.resultSceneHash,
    payload: content.payload,
  });
}

/** Predicate 3's judgment: is the existing envelope THIS decision, already durable? PURE. */
export function npcSceneDecisionEquivalent(
  left: ChatNpcSceneDecisionContent,
  right: ChatNpcSceneDecisionContent,
): boolean {
  return canonicalNpcSceneDecisionBytes(left) === canonicalNpcSceneDecisionBytes(right);
}
