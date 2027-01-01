import { z } from "zod";
import {
  exchangeTraceJsonOutputSchema,
  type ExchangeTraceJsonOutput,
} from "@/contracts/turns/chat-exchange-trace";
import { apiDelete, apiGet, apiPatch, apiPost, withQuery } from "@/lib/client/api";
import { agentHealthSchema, compositionHealthSchema } from "./api-inspector/health";
import { affordancePreviewSchema, physicalGuidancePreviewSchema } from "./api-inspector/mechanics-preview";
import {
  episodePatchResponseSchema,
  episodeScoresSchema,
  factPatchResponseSchema,
  inspectorOverviewSchema,
  inspectorPromptSchema,
  inspectorSummarySchema,
  type InspectorFactCreate,
  type InspectorFactPatch,
} from "./api-inspector/memory";
import { visualStatePreviewSchema } from "./api-inspector/visual-state";

export {
  inspectorFactSchema,
  type InspectorFact,
  inspectorEpisodeSchema,
  type InspectorEpisode,
  inspectorSummarySchema,
  type InspectorSummary,
  inspectorOverviewSchema,
  type InspectorOverview,
  inspectorPromptSchema,
  type InspectorPrompt,
  episodeScoresSchema,
  type EpisodeScores,
  type InspectorFactPatch,
  type InspectorFactCreate,
} from "./api-inspector/memory";
export {
  affordancePreviewResolutionSchema,
  type AffordancePreviewResolution,
  affordancePreviewDomainSchema,
  type AffordancePreviewDomain,
  affordancePreviewSchema,
  type AffordancePreview,
  type PhysicalGuidanceCandidate,
  type PhysicalGuidanceActionOutcome,
  physicalGuidancePreviewSchema,
  type PhysicalGuidancePreview,
} from "./api-inspector/mechanics-preview";
export {
  type VisualStateSuppressionRow,
  visualStateFeatureRowSchema,
  type VisualStateFeatureRow,
  type VisualStateCompositionRow,
  visualStateCandidateRowSchema,
  type VisualStateCandidateRow,
  type VisualStateSetComparisonRow,
  type VisualStateDigestFactRow,
  type VisualStateImageDigestRow,
  type VisualStateMeasurementsRow,
  visualStatePreviewSchema,
  type VisualStatePreview,
} from "./api-inspector/visual-state";
export {
  agentFailureRowSchema,
  type AgentFailureRow,
  agentRunDetailRowSchema,
  type AgentRunDetailRow,
  agentRunRowSchema,
  type AgentRunRow,
  type AgentRunStatRow,
  agentHealthSchema,
  type AgentHealth,
  compositionFallbackRowSchema,
  type CompositionFallbackRow,
  compositionHealthSchema,
  type CompositionHealth,
} from "./api-inspector/health";

const base = (chatId: string) => `/api/admin/self/chat-inspector/${chatId}`;

export const chatInspectorApi = {
  overview: (chatId: string) => apiGet(inspectorOverviewSchema, base(chatId)),
  prompt: (chatId: string) => apiGet(inspectorPromptSchema, `${base(chatId)}/prompt`),
  affordances: (chatId: string) => apiGet(affordancePreviewSchema, `${base(chatId)}/affordances`),
  physicalGuidance: (chatId: string) =>
    apiGet(physicalGuidancePreviewSchema, `${base(chatId)}/physical-guidance`),
  visualState: (chatId: string) => apiGet(visualStatePreviewSchema, `${base(chatId)}/visual-state`),
  agentFailures: (chatId: string, days?: number) =>
    apiGet(agentHealthSchema, withQuery(`${base(chatId)}/agent-failures`, days ? { days: String(days) } : {})),
  compositionFallbacks: (chatId: string, days?: number) =>
    apiGet(
      compositionHealthSchema,
      withQuery(`${base(chatId)}/composition-fallbacks`, days ? { days: String(days) } : {}),
    ),
  createFact: (chatId: string, body: InspectorFactCreate) =>
    apiPost(z.object({ id: z.string().min(1) }), `${base(chatId)}/facts`, body),
  updateFact: (chatId: string, factId: string, patch: InspectorFactPatch) =>
    apiPatch(factPatchResponseSchema, `${base(chatId)}/facts/${factId}`, patch),
  updateEpisode: (chatId: string, episodeId: string, summary: string) =>
    apiPatch(episodePatchResponseSchema, `${base(chatId)}/episodes/${episodeId}`, { summary }),
  deleteEpisode: (chatId: string, episodeId: string) => apiDelete(`${base(chatId)}/episodes/${episodeId}`),
  scoreEpisodes: (chatId: string, query: string) =>
    apiGet(episodeScoresSchema, withQuery(`${base(chatId)}/episodes/score`, { q: query })),
  updateSummary: (chatId: string, summary: string) =>
    apiPatch(inspectorSummarySchema, `${base(chatId)}/summary`, { summary }),
  /**
   * Exchange traces (#637): parsed with slice A's own versioned-output schema
   * rather than one of the inspector's forgiving local schemas, so a field this
   * module doesn't yet know about survives the client seam instead of being
   * stripped by an unrelated zod shape.
   */
  traces: (chatId: string, query?: { limit?: number; traceId?: string; messageId?: string }) =>
    apiGet(
      exchangeTraceJsonOutputSchema,
      withQuery(`${base(chatId)}/traces`, {
        limit: query?.limit,
        traceId: query?.traceId,
        messageId: query?.messageId,
      }),
    ),
};

export type { ExchangeTraceJsonOutput };
