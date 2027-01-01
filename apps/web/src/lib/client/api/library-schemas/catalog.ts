import { z } from "zod";
import {
  braOverridesSchema,
  hairOcclusionSchema,
  itemKindSchema,
  itemSensorySchema,
  locationScaleSchema,
  socialReactionCardExtrasSchema,
} from "@/contracts";
import { imageRecordSchema } from "../images";
import { ambientSchema, arrayOf, idSchema, nameSchema, optionalId, optionalText, tagsSchema, textOr, visibilitySchema } from "../shared";

export const locationSummarySchema = z.object({
  id: idSchema,
  name: nameSchema,
  description: textOr(""),
  tags: tagsSchema,
  imageId: optionalId,
  /** Facet columns for the library browse. */
  scale: locationScaleSchema.catch("room"),
});
export type LocationSummary = z.infer<typeof locationSummarySchema>;

export const locationConnectionSchema = z.object({
  id: idSchema,
  name: nameSchema,
});
export type LocationConnection = z.infer<typeof locationConnectionSchema>;

export const locationDetailSchema = locationSummarySchema.extend({
  ambient: ambientSchema,
  area: optionalText,
  links: arrayOf(locationConnectionSchema),
  visibility: visibilitySchema,
  /** Viewer owns it — false ⇒ the editor shows a read-only preview + clone CTA. */
  mine: z.boolean().catch(true),
});
export type LocationDetail = z.infer<typeof locationDetailSchema>;

/** The jsonb `definition` slice of an item (kind/name/description live on columns). */
const itemDefinitionPartsSchema = z
  .object({
    coverage: tagsSchema,
    /** Authoring-time template the item started from; never sent to gameplay prompts. */
    category: z
      .string()
      .nullish()
      .catch(null)
      .transform((v) => v ?? null),
    /** Object subtype id (vocabulary; behavior comes later). */
    subtype: z
      .string()
      .nullish()
      .catch(null)
      .transform((v) => v ?? null),
    /** Wearer-target id (contracts/items/wearer.ts); null = unspecified (matches every wearer filter). */
    wearer: z
      .string()
      .nullish()
      .catch(null)
      .transform((v) => v ?? null),
    /** Primary color: family/accent ids (contracts/items/colors.ts) + free-text shade. */
    color: z
      .object({
        family: z.string().min(1),
        shade: z
          .string()
          .nullish()
          .catch(null)
          .transform((v) => v ?? null),
        accent: z
          .string()
          .nullish()
          .catch(null)
          .transform((v) => v ?? null),
      })
      .nullish()
      .catch(null)
      .transform((v) => v ?? null),
    /** Headwear only: the hair-occlusion override; null = the type's default (contracts/items/hair-occlusion.ts). */
    hairOcclusion: hairOcclusionSchema
      .nullish()
      .catch(null)
      .transform((v) => v ?? null),
    braOverrides: braOverridesSchema.nullish().catch(null).transform((v) => v ?? null),
    layer: z
      .union([z.literal(0), z.literal(1), z.literal(2), z.literal(3)])
      .nullish()
      .catch(null)
      .transform((v) => v ?? null),
    opacity: z.enum(["opaque", "sheer"]).catch("opaque"),
    sensory: itemSensorySchema.catch({}),
    fields: z.record(z.string(), z.unknown()).catch({}),
  })
  .catch(() => ({
    coverage: [] as string[],
    category: null,
    subtype: null,
    wearer: null,
    color: null,
    hairOcclusion: null,
    braOverrides: null,
    layer: null,
    opacity: "opaque" as const,
    sensory: {},
    fields: {},
  }));
export type ItemDefinitionParts = z.infer<typeof itemDefinitionPartsSchema>;

export const itemSummarySchema = z.object({
  id: idSchema,
  kind: itemKindSchema.catch("object"),
  name: nameSchema,
  description: textOr(""),
  tags: tagsSchema,
  imageId: optionalId,
  /** Facet slice for library chips/grouping (the list payload already carries the row's definition). */
  definition: itemDefinitionPartsSchema,
});
export type ItemSummary = z.infer<typeof itemSummarySchema>;

export const itemDetailSchema = itemSummarySchema.extend({
  /** Viewer owns it — false ⇒ the editor shows a read-only preview + clone CTA. */
  mine: z.boolean().catch(true),
  visibility: visibilitySchema,
});
export type ItemDetail = z.infer<typeof itemDetailSchema>;

// ---------------------------------------------------------------------------
// Social-reaction cards
// ---------------------------------------------------------------------------

export const socialCardSummarySchema = z.object({
  id: idSchema,
  name: nameSchema,
  description: textOr(""),
  tags: tagsSchema,
  visibility: visibilitySchema,
  /** The `kind` lives in the definition JSONB; surfaced for the library bucket + tag. */
  definition: socialReactionCardExtrasSchema.catch(() =>
    socialReactionCardExtrasSchema.parse({}),
  ),
});
export type SocialCardSummary = z.infer<typeof socialCardSummarySchema>;

/** Detail adds `mine` (viewer owns it) so the builder offers edit vs clone-to-library. */
export const socialCardDetailSchema = socialCardSummarySchema.extend({
  mine: z.boolean().catch(true),
});
export type SocialCardDetail = z.infer<typeof socialCardDetailSchema>;

export const entityImageSchema = z.object({
  image: imageRecordSchema.nullable().catch(null),
});

export const itemReferenceImageSchema = z.object({ referenceImageId: idSchema.nullable() });
const itemImageJobSchema = z.object({ id: idSchema, status: z.enum(["pending", "ready", "failed"]) });
export const itemImageSchema = entityImageSchema.extend({ ...itemReferenceImageSchema.shape, job: itemImageJobSchema.optional() });
export const itemImageStartedSchema = z.object({ jobId: idSchema });

/** Batch background-job response (image generation, item classify): how many entities were queued. */
export const batchQueuedSchema = z
  .object({ queued: z.number().catch(0) })
  .catch({ queued: 0 });

/** ✦ Draft-from-description proposal — registry-grounded server-side. */
export const itemDraftProposalSchema = z.object({
  category: z.string().optional().catch(undefined),
  subtype: z.string().optional().catch(undefined),
  layer: z
    .union([z.literal(0), z.literal(1), z.literal(2), z.literal(3)])
    .optional()
    .catch(undefined),
  wearer: z.string().optional().catch(undefined),
  color: z
    .object({
      family: z.string(),
      shade: z.string().optional().catch(undefined),
    })
    .optional()
    .catch(undefined),
  opacity: z.enum(["opaque", "sheer"]).optional().catch(undefined),
  /** Headwear only, and only when the description differs from the type's default band. */
  hairOcclusion: hairOcclusionSchema.optional().catch(undefined),
  coverage: z.array(z.string()).optional().catch(undefined),
  sensory: z
    .object({
      appearance: z.string().optional().catch(undefined),
      scent: z.string().optional().catch(undefined),
      tactile: z.string().optional().catch(undefined),
    })
    .optional()
    .catch(undefined),
});
export type ItemDraftProposal = z.infer<typeof itemDraftProposalSchema>;
