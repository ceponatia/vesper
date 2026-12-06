import { z } from "zod";
import spec from "../../../../../ops/runpod/workflows/video-recipes.json";

export const videoRole = z.enum(["startFrame", "endFrame"]);
export type VideoRole = z.infer<typeof videoRole>;

export const videoRoleLabels: Record<VideoRole, string> = {
  startFrame: "Start frame",
  endFrame: "End frame",
};

export const videoSeed = z.number().int().min(0).max(2 ** 48 - 1);
export const videoPrompt = z.string().trim().min(1).max(2000);
const recipeId = z.string().min(1).max(80).regex(/^[a-z0-9-]+$/);
const sizeId = z.string().min(1).max(32);
export const videoSource = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("image"), id: z.string().trim().min(1).max(100) }),
  z.strictObject({ kind: z.literal("file"), path: z.string().trim().min(1).max(4096) }),
]);
export type VideoSource = z.infer<typeof videoSource>;

const presetSize = z.object({
  id: sizeId,
  label: z.string(),
  width: z.number().positive().int().multipleOf(64),
  height: z.number().positive().int().multipleOf(64),
});

export const videoCatalog = z.object({
  fps: z.literal(24),
  durations: z.array(z.object({ seconds: z.number().int().positive(), sizes: z.array(presetSize).min(1) })).min(1),
  recipes: z.array(z.object({
    id: recipeId, label: z.string(), description: z.string(),
    roles: z.array(videoRole), seconds: z.array(z.number().int().positive()).min(1),
  })).min(1),
}).parse(spec);

export const videoFrameCount = (seconds: number) => seconds * videoCatalog.fps + 1;
export const videoSizeFor = (seconds: number, size: string) =>
  videoCatalog.durations.find((item) => item.seconds === seconds)?.sizes.find((item) => item.id === size);

// Serializable draft/replay data. Current-catalog admission is a separate
// check so retired recipes and settings can still be shown in saved history.
export const videoSettings = z.strictObject({
  recipe: recipeId,
  seconds: z.number().positive().int().max(60),
  size: sizeId,
  seed: videoSeed.optional(),
  prompt: videoPrompt,
  media: z.partialRecord(videoRole, videoSource),
});
export type VideoSettings = z.infer<typeof videoSettings>;

export const videoSubmission = videoSettings.superRefine((value, ctx) => {
  const recipe = videoCatalog.recipes.find((item) => item.id === value.recipe);
  if (!recipe) {
    ctx.addIssue({ code: "custom", path: ["recipe"], message: "Choose an available video recipe." });
    return;
  }
  if (!recipe.seconds.includes(value.seconds) || !videoSizeFor(value.seconds, value.size)) {
    ctx.addIssue({ code: "custom", path: ["size"], message: "This duration and size are not supported together." });
  }
  for (const role of videoRole.options) {
    if (recipe.roles.includes(role) !== (value.media[role] !== undefined)) {
      ctx.addIssue({ code: "custom", path: ["media", role], message: `Check the ${videoRoleLabels[role].toLowerCase()} for this recipe.` });
    }
  }
});

export const videoMediaDigests = z.partialRecord(videoRole, z.string().regex(/^[a-f0-9]{64}$/));
export type VideoMediaDigests = z.infer<typeof videoMediaDigests>;

export const videoOutput = z.strictObject({
  width: z.number().int().positive().max(1920),
  height: z.number().int().positive().max(1920),
  fps: z.number().int().positive().max(60),
  frames: z.number().int().positive().max(3601),
});
export type VideoOutput = z.infer<typeof videoOutput>;
