import { z } from "zod";
import { arrayOf, optionalId, textOr } from "@/lib/client/api/shared";

/** Client data layer for the explicitly self-scoped owner-admin chat inspector. */
export const inspectorFactSchema = z.object({
  id: z.string().min(1),
  kind: textOr("knowledge"),
  subjectKind: textOr("character"),
  subjectId: optionalId,
  subjectName: textOr(""),
  text: textOr(""),
  tags: z.array(z.string()).catch([]),
  confidence: z.number().catch(0),
  status: z.enum(["active", "superseded", "retracted"]).catch("active"),
  pinned: z.boolean().catch(false),
  origin: z.enum(["extracted", "player", "dev"]).catch("extracted"),
  sourceTurnId: optionalId,
  sourceMessageId: optionalId,
  supersededById: optionalId,
  createdAt: optionalId,
  supersededAt: optionalId,
});
export type InspectorFact = z.infer<typeof inspectorFactSchema>;

export const inspectorEpisodeSchema = z.object({
  id: z.string().min(1),
  turnNumber: z.number().catch(0),
  summary: textOr(""),
  sourceMessageId: optionalId,
  createdAt: optionalId,
  embedded: z.boolean().catch(false),
});
export type InspectorEpisode = z.infer<typeof inspectorEpisodeSchema>;

export const inspectorSummarySchema = z.object({
  summary: textOr(""),
  watermarkAt: optionalId,
  coveredExchanges: z.number().catch(0),
});
export type InspectorSummary = z.infer<typeof inspectorSummarySchema>;

export const inspectorOverviewSchema = z.object({
  facts: arrayOf(inspectorFactSchema),
  episodes: arrayOf(inspectorEpisodeSchema),
  summary: inspectorSummarySchema.nullable().catch(null),
  character: z.object({ id: textOr(""), name: textOr("") }).catch({ id: "", name: "" }),
});
export type InspectorOverview = z.infer<typeof inspectorOverviewSchema>;

export const inspectorPromptSchema = z.object({
  prefix: textOr(""),
  tail: textOr(""),
  memory: z
    .object({
      facts: z.array(z.string()).catch([]),
      episodes: z.array(z.string()).catch([]),
    })
    .catch({ facts: [], episodes: [] }),
  memoryQueries: z.array(z.string()).catch([]),
});
export type InspectorPrompt = z.infer<typeof inspectorPromptSchema>;

export const episodeScoresSchema = z.object({
  scores: arrayOf(z.object({ id: z.string().min(1), score: z.number().catch(0) })),
  degraded: z.boolean().catch(false),
});
export type EpisodeScores = z.infer<typeof episodeScoresSchema>;

export const factPatchResponseSchema = z.object({
  fact: inspectorFactSchema,
  embedDegraded: z.boolean().catch(false),
});

export const episodePatchResponseSchema = z.object({
  episode: inspectorEpisodeSchema,
  embedDegraded: z.boolean().catch(false),
});

export interface InspectorFactPatch {
  text?: string;
  pinned?: boolean;
  status?: "active" | "retracted";
}

export interface InspectorFactCreate {
  text: string;
  subjectName?: string;
  subjectKind?: string;
  kind?: string;
  pinned?: boolean;
}
