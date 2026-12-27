import { z } from "zod";
import { intimateActionSchema, intimateActivities } from "./intimate";

const participant = z.string().min(1);
const scope = z.strictObject({
  actor: participant,
  recipient: participant,
  action: intimateActionSchema,
}).refine(s => s.actor !== s.recipient);

export type IntimateScope = z.infer<typeof scope>;

const phase = z.enum(["idle", "pending", "agreed", "underway", "declined", "withdrawn", "interrupted", "completed"]);
const record = z.strictObject({
  knowsInterest: z.boolean(),
  experience: z.enum(["positive", "negative"]).optional(),
  refused: z.boolean(),
});

/** One action and ordered pair. Never share either participant's private evaluation. */
export const intimateHistorySchema = z.strictObject({
  scope,
  revision: z.int().nonnegative(),
  phase,
  proposer: participant.optional(),
  condition: z.enum(["privacy", "position", "rest"]).optional(),
  sharedCue: z.boolean(),
  completions: z.int().nonnegative(),
  actor: record,
  recipient: record,
}).refine(h => {
  const open = h.phase === "pending" || h.phase === "agreed" || h.phase === "underway";
  if (open !== (h.proposer !== undefined)) return false;
  if (h.proposer && h.proposer !== h.scope.actor && h.proposer !== h.scope.recipient) return false;
  if (!h.completions && (h.sharedCue || h.phase === "completed")) return false;
  if (h.phase === "declined" && !h.actor.refused && !h.recipient.refused) return false;
  if (h.condition && h.phase !== "pending") return false;
  if (open && (h.actor.refused || h.recipient.refused)) return false;
  return h.phase !== "underway" || intimateActivities[h.scope.action].physicalSupport;
});

export type IntimateHistory = z.infer<typeof intimateHistorySchema>;

export function emptyIntimateHistory(scope: IntimateScope): IntimateHistory {
  return {
    scope,
    revision: 0,
    phase: "idle",
    sharedCue: false,
    completions: 0,
    actor: { knowsInterest: false, refused: false },
    recipient: { knowsInterest: false, refused: false },
  };
}
