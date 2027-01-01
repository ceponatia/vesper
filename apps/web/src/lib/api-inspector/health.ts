import { z } from "zod";
import { arrayOf, optionalId, textOr } from "@/lib/client/api/shared";

export const agentFailureRowSchema = z.object({
  legId: textOr("unknown"),
  kind: z.enum(["timeout", "api_error", "parse_failed"]).catch("timeout"),
  cause: textOr("unknown"),
  messageId: optionalId,
  modelId: textOr(""),
  provider: optionalId,
  promptChars: z.number().catch(0),
  maxOutputTokens: z.number().catch(0),
  timeoutMs: z.number().catch(0),
  latencyMs: z.number().catch(0),
  detail: textOr(""),
  reasoningProfile: textOr("off"),
  reasoningEnabled: z.boolean().catch(false),
  at: textOr(""),
});
export type AgentFailureRow = z.infer<typeof agentFailureRowSchema>;

const tallyRowSchema = z.object({ key: textOr(""), count: z.number().catch(0) });

const failureReportSchema = z.object({
  recent: arrayOf(agentFailureRowSchema),
  total: z.number().catch(0),
  byLeg: arrayOf(tallyRowSchema),
  byCause: arrayOf(tallyRowSchema),
});
const EMPTY_FAILURE_REPORT = { recent: [], total: 0, byLeg: [], byCause: [] };

export const agentRunDetailRowSchema = z.object({ label: textOr(""), items: arrayOf(z.string().catch("")) });
export type AgentRunDetailRow = z.infer<typeof agentRunDetailRowSchema>;

export const agentRunRowSchema = z.object({
  legId: textOr("unknown"),
  messageId: optionalId,
  modelId: textOr(""),
  provider: optionalId,
  promptChars: z.number().catch(0),
  maxOutputTokens: z.number().catch(0),
  latencyMs: z.number().catch(0),
  summary: textOr(""),
  details: arrayOf(agentRunDetailRowSchema),
  reasoningProfile: textOr("off"),
  reasoningEnabled: z.boolean().catch(false),
  at: textOr(""),
});
export type AgentRunRow = z.infer<typeof agentRunRowSchema>;

const runStatRowSchema = z.object({
  key: textOr(""),
  count: z.number().catch(0),
  medianMs: z.number().catch(0),
  maxMs: z.number().catch(0),
});
export type AgentRunStatRow = z.infer<typeof runStatRowSchema>;

const runReportSchema = z.object({
  recent: arrayOf(agentRunRowSchema),
  total: z.number().catch(0),
  byLeg: arrayOf(runStatRowSchema),
});
const EMPTY_RUN_REPORT = { recent: [], total: 0, byLeg: [] };

/**
 * Global fields remain as empty compatibility defaults for the current UI, but
 * the self-scoped API never returns cross-chat data.
 */
export const agentHealthSchema = z.object({
  days: z.number().catch(7),
  chat: failureReportSchema,
  global: failureReportSchema.catch(EMPTY_FAILURE_REPORT).default(EMPTY_FAILURE_REPORT),
  runs: runReportSchema.catch(EMPTY_RUN_REPORT).default(EMPTY_RUN_REPORT),
  runsGlobal: runReportSchema.catch(EMPTY_RUN_REPORT).default(EMPTY_RUN_REPORT),
});
export type AgentHealth = z.infer<typeof agentHealthSchema>;

export const compositionFallbackRowSchema = z.object({
  site: textOr("departure"),
  code: textOr("drain_short"),
  messageId: optionalId,
  detail: textOr(""),
  at: textOr(""),
});
export type CompositionFallbackRow = z.infer<typeof compositionFallbackRowSchema>;

const compositionReportSchema = z.object({
  recent: arrayOf(compositionFallbackRowSchema),
  total: z.number().catch(0),
  byCode: arrayOf(tallyRowSchema),
  bySite: arrayOf(tallyRowSchema),
});
const EMPTY_COMPOSITION_REPORT = { recent: [], total: 0, byCode: [], bySite: [] };

export const compositionHealthSchema = z.object({
  days: z.number().catch(7),
  chat: compositionReportSchema,
  global: compositionReportSchema.catch(EMPTY_COMPOSITION_REPORT).default(EMPTY_COMPOSITION_REPORT),
});
export type CompositionHealth = z.infer<typeof compositionHealthSchema>;
