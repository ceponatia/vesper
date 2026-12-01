import { z } from "zod";
import { imageGeneratorUploadSchema, SCENE_POSE_UPLOAD_SOURCE } from "./image-generator-upload";
import { referenceViewWardrobeSchema } from "./reference-views";

export const scenePoseSelectionSchema = z.object({
  imageId: z.string().min(1).max(120),
  wardrobe: referenceViewWardrobeSchema,
});
export type ScenePoseSelection = z.infer<typeof scenePoseSelectionSchema>;

export const scenePoseOptionSchema = imageGeneratorUploadSchema.extend({
  source: z.literal(SCENE_POSE_UPLOAD_SOURCE),
});
export type ScenePoseOption = z.infer<typeof scenePoseOptionSchema>;

export const scenePoseChoicesSchema = z.object({
  uploads: z.array(scenePoseOptionSchema),
  profileProblem: z.string().nullable(),
  fronts: z.object({
    clothed: z.string().nullable(),
    bare: z.string().nullable(),
  }),
});
export type ScenePoseChoices = z.infer<typeof scenePoseChoicesSchema>;
