import { z } from "zod";
import { milestoneSchema, relationshipSampleSchema, relationshipTextureSchema } from "@/contracts";
import { arrayOf, idSchema, nameSchema, textOr } from "../shared";

/** The Relationship panel payload — two axes: regard and familiarity. */
export const chatRelationshipSchema = z.object({
  regardBand: z
    .object({ id: z.string(), label: z.string() })
    .catch({ id: "neutral", label: "Neutral" }),
  regard: z.number().catch(0),
  familiarityBand: z
    .object({ id: z.string(), label: z.string() })
    .catch({ id: "strangers", label: "Strangers" }),
  familiarity: z.number().catch(0),
  /** The named 2D corner ("Old enemy", "Beloved") or the composed middle ("Familiar · Cool"). */
  region: textOr(""),
  relationship: relationshipTextureSchema.catch({
    kind: "",
    history: "",
    presented: undefined,
    looming: false,
  }),
  history: z.array(relationshipSampleSchema).catch([]),
  milestones: z.array(milestoneSchema).catch([]),
  /** The rolling summary, read-only — "the story so far". */
  storySoFar: textOr(""),
  openLoops: z.array(z.string()).catch([]),
  /** Open wants + revealed secrets — never unrevealed ones. */
  wants: z
    .array(z.object({ want: z.string(), why: z.string().catch("") }))
    .catch([]),
  clockMinutes: z.number().catch(0),
});
export type ChatRelationship = z.infer<typeof chatRelationshipSchema>;

// --- Relationship matrix ----------------------------------------------------

/** A live directed edge record (scalars; band labels derive client-side). */
export const liveEdgeRecordSchema = z.object({
  familiarity: z.number().catch(0),
  regard: z.number().catch(0),
  kind: textOr(""),
  history: textOr(""),
  presented: z
    .object({
      lean: z.enum(["masks_warmth", "masks_dislike"]),
      note: textOr(""),
    })
    .optional()
    .catch(undefined),
  looming: z.boolean().catch(false),
});
export type LiveEdgeRecord = z.infer<typeof liveEdgeRecordSchema>;

/** The authored form surfaces write: band ids + texture. */
export interface AuthoredEdgeRecord {
  familiarity: string;
  regard: string;
  kind: string;
  history: string;
  presented?: { lean: "masks_warmth" | "masks_dislike"; note: string };
  looming: boolean;
}

export const chatRelationshipsSchema = z.object({
  edges: arrayOf(
    z.object({
      fromCharacterId: idSchema,
      toCharacterId: idSchema,
      record: liveEdgeRecordSchema,
    }),
  ),
  /** "Them → you" rows: each member's live player edge. */
  playerEdges: arrayOf(
    z.object({ characterId: idSchema, record: liveEdgeRecordSchema }),
  ),
  roster: arrayOf(
    z.object({
      characterId: idSchema,
      name: nameSchema,
      sort: z.number().catch(0),
    }),
  ),
});
export type ChatRelationships = z.infer<typeof chatRelationshipsSchema>;

const libraryRelationshipEdgeSchema = z.object({
  toCharacterId: idSchema,
  toName: nameSchema,
  record: z.object({
    familiarity: z.string().catch("strangers"),
    regard: z.string().catch("neutral"),
    kind: textOr(""),
    history: textOr(""),
    presented: z
      .object({
        lean: z.enum(["masks_warmth", "masks_dislike"]),
        note: textOr(""),
      })
      .optional()
      .catch(undefined),
    looming: z.boolean().catch(false),
  }),
});

export const libraryRelationshipsSchema = z.object({
  revision: z.number().int().nonnegative().max(2_147_483_647),
  edges: arrayOf(libraryRelationshipEdgeSchema),
});
export const libraryRelationshipsConflictSchema = z.object({
  error: z.object({ code: z.literal("relationship_conflict"), message: z.string() }),
  current: libraryRelationshipsSchema,
});
export type LibraryRelationships = z.infer<typeof libraryRelationshipsSchema>;
