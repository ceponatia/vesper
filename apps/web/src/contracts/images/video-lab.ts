import { z } from "zod";
import spec from "./video-recipes.json";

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

// Hosted controls are independent of the frozen LTX catalog used to validate
// legacy receipts. Supported values describe Wiro's PixVerse V6 endpoint.
export const hostedVideoModel = "pixverse/image-to-video-v6";
export const hostedVideo = {
  durations: [5, 10, 15],
  qualities: ["360p", "540p", "720p", "1080p"],
  ratios: ["16:9", "9:16", "1:1", "4:3", "3:4", "3:2", "2:3", "21:9"],
  recipes: [
    { id: "pixverse-text-v1", label: "Text to video", roles: [] },
    { id: "pixverse-start-v1", label: "Animate a still", roles: ["startFrame"] },
    { id: "pixverse-start-end-v1", label: "First and last frames", roles: ["startFrame", "endFrame"] },
  ] as readonly { id: string; label: string; roles: readonly VideoRole[] }[],
} as const;

export const hostedVideoDraft = z.strictObject({
  ...videoSettings.shape,
  seconds: z.literal(hostedVideo.durations),
  size: z.enum(hostedVideo.qualities),
  ratio: z.enum(hostedVideo.ratios).optional(),
  seed: z.number().int().min(0).max(2147483647).optional(),
  audio: z.boolean(),
}).superRefine((value, ctx) => {
  const recipe = hostedVideo.recipes.find((item) => item.id === value.recipe);
  if (!recipe) {
    ctx.addIssue({ code: "custom", path: ["recipe"], message: "Choose an available video recipe." });
    return;
  }
  for (const role of videoRole.options) {
    if (recipe.roles.includes(role) !== (value.media[role] !== undefined)) {
      ctx.addIssue({ code: "custom", path: ["media", role], message: `Check the ${videoRoleLabels[role].toLowerCase()}.` });
    }
  }
  if ((recipe.roles.length === 0) !== (value.ratio !== undefined)) {
    ctx.addIssue({ code: "custom", path: ["ratio"], message: "Aspect ratio can only be set for text-to-video." });
  }
});
export type HostedVideoDraft = z.infer<typeof hostedVideoDraft>;

export const hostedVideoRun = z.object({
  id: z.uuid(), settings: hostedVideoDraft, provider: z.literal("wiro"),
  model: z.string(), createdAt: z.iso.datetime(),
  status: z.enum(["submitting", "pending", "submission_unknown", "failed", "saved"]),
  cleanup: z.enum(["not_ready", "pending", "complete"]),
  message: z.string().nullable(), savedAt: z.iso.datetime().nullable(),
});
export type HostedVideoRun = z.infer<typeof hostedVideoRun>;
