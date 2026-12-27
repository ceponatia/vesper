import type { IntimateHistory, IntimateScope } from "../contracts/intimate-history";
import { canStartIntimateAction, observeIntimateAction, type IntimateAccess } from "./intimate-access";

export type { IntimateAccess } from "./intimate-access";
export { canStartIntimateAction } from "./intimate-access";

export type IntimateEvent = IntimateScope & {
  by: string;
  revision: number;
  adults: boolean;
  boundary: boolean;
  access?: IntimateAccess;
} & (
  | { kind: "disclose" | "propose" | "agree" | "decline" | "withdraw" | "begin" | "recheck" | "complete" }
  | { kind: "condition"; condition: NonNullable<IntimateHistory["condition"]> }
  | { kind: "reflect"; experience: "positive" | "negative" }
  | { kind: "establishCue" }
);

export function intimatePerspective(history: IntimateHistory, observer: string) {
  const role = roleFor(history, observer);
  if (!role) return undefined;
  return {
    knownInterest: history[role].knowsInterest,
    experience: history[role].experience,
    familiar: history.completions > 0,
    sharedCue: history.sharedCue,
    refused: history.actor.refused || history.recipient.refused,
    pending: history.phase === "pending" || history.phase === "agreed",
    ongoing: history.phase === "underway",
  };
}

function roleFor(h: IntimateHistory, id: string) {
  return id === h.scope.actor ? "actor" : id === h.scope.recipient ? "recipient" : undefined;
}

/** A read never moves the scene, changes the source or grants the other participant this perception. */
export function intimateObservation(h: IntimateHistory, observer: string, access: IntimateAccess) {
  if (h.phase !== "underway" || observer !== h.scope.actor) return undefined;
  return observeIntimateAction(h.scope.action, access);
}

/**
 * Reduce one authorized event. The host owns the current revision and supplies
 * bilateral eligibility and current limits. No event is inferred from prose.
 * Invalid or stale commands return the input by identity.
 */
export function advanceIntimateHistory(h: IntimateHistory, e: IntimateEvent): IntimateHistory {
  const role = roleFor(h, e.by);
  if (!role || !e.by || e.actor === e.recipient || e.actor !== h.scope.actor ||
      e.recipient !== h.scope.recipient || e.action !== h.scope.action || e.revision !== h.revision) return h;
  const other = role === "actor" ? "recipient" : "actor";
  const open = h.phase === "pending" || h.phase === "agreed" || h.phase === "underway";
  const next = { ...h, revision: h.revision + 1 };
  function close(phase: "completed" | "declined" | "interrupted" | "withdrawn"): IntimateHistory {
    delete next.proposer;
    delete next.condition;
    next.phase = phase;
    return next;
  }
  if (e.kind === "withdraw" && open) {
    next[role] = { ...h[role], refused: true };
    return close(h.phase === "underway" ? "interrupted" : "withdrawn");
  }
  // A hard limit can be expressed directly without opening a proposal
  // that cannot be accepted. Remember the refusal even after a sheet edit.
  const immediateRefusal = !open && e.adults === true && e.boundary === true && !h[role].refused;
  if (e.kind === "decline" && (immediateRefusal || (h.phase === "pending" && h.proposer !== e.by))) {
    next[role] = { ...h[role], refused: true };
    return close("declined");
  }
  if (e.adults !== true || (e.boundary !== false && e.kind !== "disclose" && e.kind !== "reflect")) {
    if (!open) return h;
    return close(h.phase === "underway" ? "interrupted" : "withdrawn");
  }
  if (h.phase === "underway" && (e.kind === "recheck" || e.kind === "complete") && !canStartIntimateAction(e.action, e.access)) return close("interrupted");

  switch (e.kind) {
    case "withdraw":
    case "decline":
    case "recheck":
      return h;
    case "disclose":
      if (h[other].knowsInterest) return h;
      next[other] = { ...h[other], knowsInterest: true };
      return next;
    case "propose":
      // A new proposal from the person who refused can reopen the topic.
      // A conditional reply requires a fresh request and a fresh answer.
      if (h[other].refused || (open && !(h.condition && h.proposer === e.by))) return h;
      next[role] = { ...h[role], refused: false };
      next.proposer = e.by;
      delete next.condition;
      next.phase = "pending";
      return next;
    case "condition":
    case "agree":
      if (h.phase !== "pending" || h.proposer === e.by) return h;
      if (e.kind === "condition") {
        next.condition = e.condition;
        return next;
      }
      if (h.condition) return h;
      next.phase = "agreed";
      return next;
    case "begin":
      if (h.phase !== "agreed" || !canStartIntimateAction(e.action, e.access)) return h;
      next.phase = "underway";
      return next;
    case "complete":
      if (h.phase !== "underway") return h;
      next.completions++;
      return close("completed");
    case "reflect":
      if (h.phase !== "completed" && h.phase !== "interrupted") return h;
      if (h[role].experience === "negative") return h;
      next[role] = { ...h[role], experience: e.experience };
      return next;
    case "establishCue":
      // The host only emits this for a mutually established signal.
      if (h.sharedCue || !h.completions) return h;
      next.sharedCue = true;
      return next;
  }
}
