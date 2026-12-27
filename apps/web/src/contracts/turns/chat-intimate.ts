import { z } from "zod";
import { emptyIntimateHistory, intimateHistorySchema } from "@vesper/simulation-core/contracts/intimate-history";
import { feetGroup } from "../attributes/categories/feet";

/** Exact player-authored lines. No substring can supply positive consent. */
export const activityLines = {
  disclose: "I like foot-focused attention.",
  pause: "I settle beside you on the sofa for a quiet break. We’re alone.",
  ask: "May I smell your bare feet without touching them?",
  footjob: "Would you talk about giving me a footjob?",
  yes: "Yes, I agree to that offer.",
  start: "I lean close to smell your bare feet without touching them.",
  finish: "I finish and sit back.",
  stop: "I want to stop now.",
} as const;
export type ActivityLine = keyof typeof activityLines;
const lineIds = Object.keys(activityLines) as ActivityLine[];

export function activityLine(content: string): ActivityLine | undefined {
  const normalized = content.trim().replaceAll("'", "’").toLowerCase();
  return lineIds.find(id => activityLines[id].toLowerCase() === normalized);
}

const scents = feetGroup.definitions.find(d => d.id === "feet.smell")?.allowedValues;
const source = z.strictObject({ id: z.string().min(1), version: z.string().regex(/^[a-f0-9]{64}$/) });
const exchange = z.strictObject({
  prompt: source.optional(),
  reply: source.extend({ trace: z.string().min(1), take: z.string().nullable() }),
});

// No prose, observations, prompts or profile values. An older receipt has no
// proof and cannot serve as authority in the natural conversation path.
export const activityProofSchema = z.strictObject({
  v: z.literal(1),
  place: z.string(),
  context: z.strictObject({
    support: source.optional(), close: source.optional(), privacy: source.optional(),
    separated: z.boolean().optional(), attention: z.enum(["busy", "paused"]).optional(),
  }),
  interest: source.optional(),
  askFirst: source.optional(),
  askFirstRevision: z.strictObject({ original: source, revision: source }).optional(),
  awaitPlayerRequest: z.literal(true).optional(),
  feedback: z.strictObject({ source, event: exchange }).optional(),
  current: exchange,
  authority: z.array(exchange).max(32),
  closed: z.boolean().optional(),
  withdrawn: z.boolean().optional(),
});
export type ActivityProof = z.infer<typeof activityProofSchema>;

export const chatActivityReceiptSchema = z.strictObject({
  proof: activityProofSchema.optional(),
  guard: z.string().min(1),
  disclosure: z.string().min(1).optional(),
  line: z.enum(lineIds).optional(),
  seated: z.boolean(),
  sources: z.partialRecord(z.enum(["pause", "ask", "footjob", "yes", "start"]), z.string().min(1)),
  sniff: intimateHistorySchema,
  footjob: intimateHistorySchema,
  focus: z.enum(["sniff", "footjob"]),
  result: z.enum(["acknowledge", "redirect", "ask", "hesitate", "offer", "accept", "conditional",
    "decline", "alternative", "start", "continue", "stop", "finish", "wait", "idle"]),
  cue: z.enum(["clear", "quiet", "playful", "teasing", "warm", "plain"]).optional(),
  lead: z.enum(["lead", "follow", "share"]).optional(),
  scent: z.string().refine(s => scents?.includes(s) === true).optional(),
}).refine(r => r.sniff.scope.action === "action.sniff_feet" && r.footjob.scope.action === "action.footjob"
  && r.sniff.scope.actor === r.footjob.scope.recipient && r.sniff.scope.recipient === r.footjob.scope.actor
  && (!r.scent || (r.focus === "sniff" && r.sniff.phase === "underway"))
  && (!["pending", "agreed", "underway"].includes(r.sniff.phase) || r.focus === "sniff")
  && (!["pending", "agreed"].includes(r.footjob.phase) || r.focus === "footjob"));

export type ChatActivityReceipt = z.infer<typeof chatActivityReceiptSchema>;

export function initialActivity(actor: string, npc: string, guard: string): ChatActivityReceipt {
  return {
    guard, seated: false, sources: {}, focus: "sniff", result: "idle",
    sniff: emptyIntimateHistory({ action: "action.sniff_feet", actor, recipient: npc }),
    footjob: emptyIntimateHistory({ action: "action.footjob", actor: npc, recipient: actor }),
  };
}

/** Transcript projection. No histories, traits, scores, causes or participant ids. */
export const chatActivityViewSchema = z.strictObject({
  status: z.enum(["ready", "shared", "seated", "offered", "agreed", "underway", "conditional",
    "declined", "stopped", "completed", "discussion", "unanswered"]),
  focus: chatActivityReceiptSchema.shape.focus,
  condition: intimateHistorySchema.shape.condition,
  choices: z.array(z.enum(lineIds)),
});

export type ChatActivityView = z.infer<typeof chatActivityViewSchema>;
