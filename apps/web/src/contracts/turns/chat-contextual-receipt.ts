import { contextualStateSchema } from "@vesper/simulation-core/activities";
import { z } from "zod";
import { contextualSpeechSchema } from "./chat-contextual-speech";
import { activityProofSchema } from "./chat-intimate";

export const CONTEXTUAL_EXCHANGE_LIMIT = 32;
const exchange = activityProofSchema.shape.current.required({ prompt: true });

/** Private proof for a bounded scene. Includes every contributing exchange
 * in chronological order, including the current selected take. */
export const contextualReceiptSchema = z.strictObject({
  v: z.literal(1),
  place: z.string().min(1),
  state: contextualStateSchema,
  speech: contextualSpeechSchema.optional(),
  history: z.array(exchange).min(1).max(CONTEXTUAL_EXCHANGE_LIMIT),
});
export type ContextualReceipt = z.infer<typeof contextualReceiptSchema>;
