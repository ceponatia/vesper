import { createHash } from "node:crypto";
import { diag, normalizeTypographicQuotes, type DiagnosticSink, type NpcSceneCandidate } from "@/contracts";
import { NPC_SCENE_DECISION_DROP_EVIDENCE_MAX, type NpcSceneDecisionDrop } from "./payload";

// ---------------------------------------------------------------------------
// Shared payload vocabulary (both modes)
// ---------------------------------------------------------------------------

/** Bounded detail/summary length inside the payload — the envelope's own cap. */
export const NPC_SCENE_DECISION_DETAIL_MAX = 200;

/**
 * The action's quote fingerprint: sha256 over the NORMALIZED, trimmed evidence
 * quote — the same normalization the grounding gate applied, so the hash
 * identifies the quote the gate actually matched rather than the model's
 * typography.
 */
export function npcSceneQuoteHash(evidence: string): string {
  return createHash("sha256").update(normalizeTypographicQuotes(evidence).trim()).digest("hex");
}

/** One bounded inspector line per candidate ("approach npc_0 → player (touching)"). */
export function npcSceneCandidateSummary(candidate: NpcSceneCandidate): string {
  switch (candidate.kind) {
    case "approach":
      return `approach ${candidate.actorRef} → ${candidate.counterpartRef} (${candidate.band}${
        candidate.facing === "toward" ? ", facing toward" : ""
      })`;
    case "depart":
      return `depart ${candidate.actorRef} ← ${candidate.counterpartRef} (${candidate.band})`;
    case "start":
      return `start ${candidate.actorRef} → ${candidate.targetRef} ${candidate.gesture} ${candidate.targetLocationId}`;
    case "update":
      return `update ${candidate.actorRef} ${candidate.contactRef} ${candidate.gesture}`;
  }
}

/**
 * The drop record's bounded verbatim excerpt: the RAW model bytes, not the
 * normalized form the grounding gate matched on. The gate normalizes in order to
 * MATCH; this record's job is to show a reviewer exactly what the model claimed,
 * typography included, so a drop can be judged against the sentence it was made
 * about. Sliced defensively even though the contract already caps parsed
 * evidence at the same bound — the payload is written without a runtime parse.
 */
export function npcSceneDropEvidence(candidate: NpcSceneCandidate): string {
  return candidate.evidence.slice(0, NPC_SCENE_DECISION_DROP_EVIDENCE_MAX);
}

/** Movement or contact, as the payload's action/drop vocabulary names a candidate. */
export function npcSceneCandidateSlot(candidate: NpcSceneCandidate): "movement" | "contact" {
  return candidate.kind === "approach" || candidate.kind === "depart" ? "movement" : "contact";
}

/** The floor entry's bounded detail — the same three notes in both modes. */
export function npcSceneFloorDetail(input: {
  readonly committed: boolean;
  readonly spanUnlocated: boolean;
  readonly composite: boolean;
}): string {
  return [
    input.committed ? "" : "no_covered_contact",
    input.spanUnlocated ? "span_unlocated" : "",
    input.composite ? "composite_departure" : "",
  ]
    .filter(Boolean)
    .join(" ")
    .slice(0, NPC_SCENE_DECISION_DETAIL_MAX);
}

/**
 * Record one dropped candidate: the bounded payload row AND its spec diagnostic
 * (`npc_scene_decision.<reason>`), so a drop appears in the durable envelope and
 * in the exchange's diagnostic stream from ONE call. Shared by both modes,
 * because a shadow tally and an authority tally must be counted the same way or
 * the rollout comparison is noise.
 */
export function recordNpcSceneDrop(
  into: NpcSceneDecisionDrop[],
  drop: NpcSceneDecisionDrop,
  severity: "info" | "warn",
  sink?: DiagnosticSink,
): void {
  into.push(drop);
  sink?.push(
    diag(severity, `npc_scene_decision.${drop.reason}`, `${drop.candidate} candidate dropped: ${drop.reason}`, {
      path: "npc_scene_decision",
      context: {
        candidate: drop.candidate,
        ...(drop.field ? { field: drop.field } : {}),
        ...(drop.detail ? { detail: drop.detail } : {}),
        ...(drop.evidence ? { evidence: drop.evidence } : {}),
      },
    }),
  );
}
