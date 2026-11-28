import { z } from "zod";
import { imageLabCreateExperimentRequestSchema, imageLabExperimentSchema } from "@vesper/image-system/lab";

export const imageLabComparisonSelectionSchema = z.string().trim().min(1).max(200);

export const imageLabCreateRequestSchema = imageLabCreateExperimentRequestSchema.and(
  z.object({ comparisonModelSlug: imageLabComparisonSelectionSchema.optional() }),
).refine((request) => request.comparisonModelSlug === undefined || (
  request.kind === "baseline_portrait" && request.instruction.length > 0 && request.inputs.length === 0 &&
  !request.modelSlug && !request.controlImageId && !request.controlKind && !request.settings
), {
  path: ["comparisonModelSlug"],
  message: "A portrait comparison uses one accepted portrait, an instruction, and the selected model's defaults",
});

export type ImageLabCreateRequest = z.infer<typeof imageLabCreateRequestSchema>;

export const appImageLabExperimentSchema = imageLabExperimentSchema.extend({
  comparisonModelSlug: imageLabComparisonSelectionSchema.nullable().default(null),
  civitaiRecovery: z.enum(["available", "recovering", "unavailable"]).nullable().optional(),
  wiroRecovery: z.enum(["available", "recovering", "unavailable"]).nullable().optional(),
  wiroRecoveryNotice: z.string().optional(),
  civitaiRecoveryNotice: z.string().optional(),
});

export type AppImageLabExperiment = z.infer<typeof appImageLabExperimentSchema>;
