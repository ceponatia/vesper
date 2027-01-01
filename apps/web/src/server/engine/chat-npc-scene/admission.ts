import {
  admitNpcSceneCandidate,
  NPC_SCENE_PLAYER_REF,
  planNpcSceneChronology,
  type DiagnosticSink,
  type NpcRef,
  type NpcSceneCandidate,
  type NpcSceneChronologyPlan,
  type NpcSceneDecisionParse,
  type NpcSceneDigest,
  type NpcSceneFloorEntry,
  type NpcSceneReplySpan,
  type NpcSceneSlot,
  type NpcSceneTier2Entry,
  type ParticipantRef,
} from "@/contracts";
import {
  NPC_SCENE_DECISION_MAX_ROWS_PER_ACTION,
  type NpcSceneDecisionAction,
  type NpcSceneDecisionDrop,
  type NpcSceneDecisionPayload,
} from "./payload";
import {
  npcSceneCandidateSlot,
  npcSceneCandidateSummary,
  npcSceneDropEvidence,
  npcSceneFloorDetail,
  npcSceneQuoteHash,
  recordNpcSceneDrop,
  NPC_SCENE_DECISION_DETAIL_MAX,
} from "./trace";

// ---------------------------------------------------------------------------
// Admission and planning (pure, SHARED by both modes)
// ---------------------------------------------------------------------------

/** The frozen floor's half of an evaluation, as the pure evaluator consumes it. */
export interface NpcSceneFloorInput {
  readonly reason: "withdrawn" | "separated";
  /** The ending NPC as a digest ref, when the subject id mapped; `null` never composites. */
  readonly subjectRef: NpcRef | null;
  /** The located action-phrase span, or `null` when the replay could not pin one (the entry then stays unordered). */
  readonly span: NpcSceneReplySpan | null;
  /** The ledger rows the floor's commits produce (whole-commit-list sequences, `contact_continued` skipped). */
  readonly rows: readonly { readonly eventRef: string; readonly sequence: number }[];
  /** Did the floor actually end anything? Zero covered contacts is an ordinary answer. */
  readonly committed: boolean;
}

export interface NpcSceneDecisionEvaluationInput {
  /** The COMPLETED assistant reply, exactly as persisted. */
  readonly reply: string;
  readonly digest: NpcSceneDigest;
  /** POST-settle-present roster refs — presence precedence; the player is implicitly present. */
  readonly presentNpcRefs: readonly NpcRef[];
  /** The slot-independent parse (`parseNpcSceneDecisionOutput`); `malformed_envelope` never reaches here. */
  readonly parse: NpcSceneDecisionParse;
  readonly floor: NpcSceneFloorInput | null;
  readonly sink?: DiagnosticSink;
}

export interface NpcSceneDecisionEvaluation {
  readonly slots: NpcSceneDecisionPayload["slots"];
  readonly actions: readonly NpcSceneDecisionAction[];
  readonly drops: readonly NpcSceneDecisionDrop[];
}

/** Which participants a candidate puts in the scene — the presence gate's question. */
function candidateParticipantRefs(candidate: NpcSceneCandidate): readonly ParticipantRef[] {
  switch (candidate.kind) {
    case "approach":
    case "depart":
      return [candidate.actorRef, candidate.counterpartRef];
    case "start":
      return [candidate.actorRef, candidate.targetRef];
    case "update":
      return [candidate.actorRef];
  }
}

/**
 * The floor's payload action. `committed` truthfully — the rows ride the same
 * transaction as this payload. The row-reference list respects the payload's
 * per-action cap (an over-cap list would degrade the whole payload on read —
 * see `NPC_SCENE_DECISION_MAX_ROWS_PER_ACTION`); the ledger rows themselves
 * are all written regardless, and the detail says when the list was sliced.
 */
function floorPayloadAction(floor: NpcSceneFloorInput, span: NpcSceneReplySpan, composite: boolean): NpcSceneDecisionAction {
  const truncated = floor.rows.length > NPC_SCENE_DECISION_MAX_ROWS_PER_ACTION;
  return {
    kind: "floor_ending",
    span,
    quoteHash: "",
    summary: `ending: ${floor.reason}${floor.subjectRef === null ? "" : ` by ${floor.subjectRef}`}`,
    resolution: floor.committed ? "committed" : "unresolved",
    detail: [
      npcSceneFloorDetail({ committed: floor.committed, spanUnlocated: floor.span === null, composite }),
      truncated ? "rows_truncated" : "",
    ]
      .filter(Boolean)
      .join(" ")
      .slice(0, NPC_SCENE_DECISION_DETAIL_MAX),
    contactRows: floor.rows.slice(0, NPC_SCENE_DECISION_MAX_ROWS_PER_ACTION).map((row) => ({ ...row })),
  };
}

/** What admission and planning produced — everything both modes agree on. */
export interface NpcSceneDecisionAdmission {
  readonly slots: NpcSceneDecisionPayload["slots"];
  readonly drops: readonly NpcSceneDecisionDrop[];
  /** The normalized ordered plan: shadow records it dry, authority executes it. */
  readonly plan: NpcSceneChronologyPlan;
}

export interface NpcSceneDecisionAdmissionInput {
  /** The COMPLETED assistant reply, exactly as persisted. */
  readonly reply: string;
  readonly digest: NpcSceneDigest;
  /** POST-settle-present roster refs — presence precedence; the player is implicitly present. */
  readonly presentNpcRefs: readonly NpcRef[];
  /** The slot-independent parse; `malformed_envelope` never reaches here. */
  readonly parse: NpcSceneDecisionParse;
  /** The floor's ORDERING half only — `null` when there is no ending, or none that could be located. */
  readonly floor: NpcSceneFloorEntry | null;
  readonly sink?: DiagnosticSink;
}

/**
 * Admit one reply's parsed slots and plan their chronology — PURE, and the ONE
 * implementation both modes run.
 *
 * The four evidence gates, presence precedence over classifier output, and the
 * chronological planner all live here precisely because shadow's measurement is
 * only evidence about authority if authority admits exactly what shadow
 * admitted. Every drop files its spec diagnostic
 * (`npc_scene_decision.<reason>`) beside the bounded payload record, so the
 * tallies exist in both the durable envelope and the exchange's diagnostic
 * stream — under the same reason codes in either mode.
 *
 * What it deliberately does NOT do is decide anything about the world: it
 * neither applies the floor's fold nor resolves a candidate. The caller's mode
 * owns that.
 */
export function admitNpcSceneDecision(input: NpcSceneDecisionAdmissionInput): NpcSceneDecisionAdmission {
  const drops: NpcSceneDecisionDrop[] = [];
  const present = new Set<ParticipantRef>([NPC_SCENE_PLAYER_REF, ...input.presentNpcRefs]);
  const context = { reply: input.reply, digest: input.digest, eligibleNpcRefs: input.presentNpcRefs };
  const tier2: NpcSceneTier2Entry[] = [];

  const pushDrop = (drop: NpcSceneDecisionDrop, severity: "info" | "warn"): void => {
    recordNpcSceneDrop(drops, drop, severity, input.sink);
  };

  /** One raw slot through malformed-trace → admission gates → presence precedence. */
  const evaluateSlot = (
    slotName: "movement" | "contact",
    slot: NpcSceneSlot<NpcSceneCandidate>,
  ): NpcSceneDecisionPayload["slots"]["movement"] => {
    switch (slot.status) {
      case "absent":
        return "absent";
      case "malformed":
        pushDrop(
          {
            candidate: slotName,
            reason: "slot_malformed",
            field: "",
            detail: (slot.issues[0] ?? "").slice(0, NPC_SCENE_DECISION_DETAIL_MAX),
            // No candidate survived the parse, so there is nothing to quote.
            evidence: "",
          },
          "warn",
        );
        return "malformed";
      case "parsed": {
        const candidate = slot.candidate;
        const admission = admitNpcSceneCandidate(context, candidate);
        if (admission.status === "dropped") {
          pushDrop(
            {
              candidate: slotName,
              reason: admission.drop.reason,
              field: admission.drop.field ?? "",
              detail: npcSceneCandidateSummary(candidate).slice(0, NPC_SCENE_DECISION_DETAIL_MAX),
              evidence: npcSceneDropEvidence(candidate),
            },
            "info",
          );
          return "parsed";
        }
        // Presence precedence: a participant not present in the POST-settle cut
        // cannot act or be a target — no name, pre-settle presence, or model
        // output rescues them.
        const away = candidateParticipantRefs(candidate).filter((ref) => !present.has(ref));
        if (away.length > 0) {
          pushDrop(
            {
              candidate: slotName,
              reason: "presence_conflict",
              field: "",
              detail: away.join(",").slice(0, NPC_SCENE_DECISION_DETAIL_MAX),
              evidence: npcSceneDropEvidence(candidate),
            },
            "warn",
          );
          return "parsed";
        }
        tier2.push({ candidate, span: admission.actionSpan });
        return "parsed";
      }
    }
  };

  let slots: NpcSceneDecisionPayload["slots"] = { movement: "absent", contact: "absent" };
  if (input.parse.status === "parsed") {
    slots = {
      movement: evaluateSlot("movement", input.parse.movement),
      contact: evaluateSlot("contact", input.parse.contact),
    };
  }

  // Chronology: the reply's own written order is the execution order; what
  // cannot be totally ordered drops (tier 2 only — the floor always survives).
  const plan = planNpcSceneChronology({ floor: input.floor, tier2 });
  for (const dropped of plan.dropped) {
    pushDrop(
      {
        candidate: npcSceneCandidateSlot(dropped.entry.candidate),
        reason: "chronology_ambiguous",
        field: "",
        detail: npcSceneCandidateSummary(dropped.entry.candidate).slice(0, NPC_SCENE_DECISION_DETAIL_MAX),
        evidence: npcSceneDropEvidence(dropped.entry.candidate),
      },
      "info",
    );
  }

  return { slots, drops, plan };
}

/** The floor's ORDERING half, as the planner takes it. `null` ⇒ nothing to order. */
function floorOrderingEntry(floor: NpcSceneFloorInput | null): NpcSceneFloorEntry | null {
  return floor !== null && floor.span !== null
    ? { reason: floor.reason, subjectRef: floor.subjectRef, span: floor.span }
    : null;
}

// ---------------------------------------------------------------------------
// Dry evaluation (SHADOW)
// ---------------------------------------------------------------------------

/**
 * Evaluate one reply for SHADOW: admit and plan for real, then record the plan
 * DRY — an admitted tier-2 candidate becomes ADMITTED, NOT COMMITTED
 * (`resolution: "unresolved"`, detail naming the shadow dry run). The scene
 * never changes from a tier-2 candidate here; only the floor's half carries
 * `committed` truth, because its rows ride the same transaction that stores
 * this payload.
 */
export function evaluateNpcSceneDecision(input: NpcSceneDecisionEvaluationInput): NpcSceneDecisionEvaluation {
  const admission = admitNpcSceneDecision({
    reply: input.reply,
    digest: input.digest,
    presentNpcRefs: input.presentNpcRefs,
    parse: input.parse,
    floor: floorOrderingEntry(input.floor),
    ...(input.sink === undefined ? {} : { sink: input.sink }),
  });

  // The normalized ordered action list — what the durable envelope records.
  const actions: NpcSceneDecisionAction[] = [];
  const pushTier2 = (entry: NpcSceneTier2Entry, composite: boolean): void => {
    actions.push({
      kind: npcSceneCandidateSlot(entry.candidate),
      span: entry.span,
      quoteHash: npcSceneQuoteHash(entry.candidate.evidence),
      summary: npcSceneCandidateSummary(entry.candidate),
      // ADMITTED, NOT COMMITTED: shadow grants no authority, so the resolver
      // never ran — "unresolved" is the resolver's silence, and the detail
      // names WHOSE silence it was so a later reader cannot mistake this for
      // a material/geometry miss.
      resolution: "unresolved",
      detail: composite ? "shadow_admitted_not_executed composite_departure" : "shadow_admitted_not_executed",
      contactRows: [],
    });
  };
  const floor = input.floor;
  for (const action of admission.plan.actions) {
    switch (action.source) {
      case "floor":
        if (floor !== null) actions.push(floorPayloadAction(floor, action.floor.span, false));
        break;
      case "composite_departure":
        if (floor !== null) actions.push(floorPayloadAction(floor, action.floor.span, true));
        pushTier2(action.depart, true);
        break;
      case "tier2":
        pushTier2(action.entry, false);
        break;
    }
  }
  // A floor whose action span could not be located never entered the planner
  // (it cannot be ordered), but its ends still committed — record it LAST,
  // spanning the whole reply, with the detail naming why it is unordered.
  if (floor !== null && floor.span === null) {
    actions.push(floorPayloadAction(floor, { start: 0, end: Math.max(1, input.reply.length) }, false));
  }

  return { slots: admission.slots, actions, drops: admission.drops };
}
