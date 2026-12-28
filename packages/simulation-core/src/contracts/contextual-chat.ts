import { z } from "zod";

/** Each neutral prototype action has one corresponding registered object.
 * These identifiers are not Worlds action definitions or permissions. */
export const contextActions = ["tea", "cards", "help"] as const;
export const contextActionSchema = z.enum(contextActions);
export type ContextAction = z.infer<typeof contextActionSchema>;

const id = z.string().min(1).max(256).regex(/^\S+$/u);
export const contextSourceSchema = z.strictObject({ id, version: id });
export const contextConditionSchema = z.string().min(1).max(64).regex(/^[a-z][a-z0-9-]*$/u);

/** Observations refer to half-open UTF-16 spans of a single committed
 * message. Raw text is temporary evidence, never a durable fact or receipt. */
export const contextObservationSchema = z.strictObject({
  start: z.number().int().nonnegative(),
  end: z.number().int().positive(),
  text: z.string().min(1).max(8192),
  actor: id.nullable(),
  speaker: id.nullable(),
  recipient: id.nullable(),
  channel: z.enum(["speech", "action", "thought", "quotation", "ooc", "unknown"]),
  mode: z.enum(["attempted", "current", "conditional", "historical", "hypothetical"]),
  kind: z.enum([
    "request", "offer", "response", "disclosure", "correction", "withdrawal", "feedback",
    "completion", "topic", "scene", "start", "condition", "self", "unsupported", "ambiguous",
  ]),
  action: contextActionSchema.optional(),
  object: id.optional(),
  referent: id.optional(),
  condition: contextConditionSchema.optional(),
  positive: z.boolean().optional(),
});
export type ContextObservation = z.infer<typeof contextObservationSchema>;

export const contextEvidenceSchema = z.strictObject({
  source: contextSourceSchema,
  observations: z.array(contextObservationSchema).max(32),
  degraded: z.enum(["malformed", "stale", "unknown_entity", "invalid_context", "unavailable"]).optional(),
});
export type ContextEvidence = z.infer<typeof contextEvidenceSchema>;
