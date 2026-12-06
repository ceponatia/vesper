import { z } from "zod";
import { videoMediaDigests, videoOutput, videoSettings } from "./video-lab";

export const runpodKind = z.enum(["image", "video"]);
export type RunpodKind = z.infer<typeof runpodKind>;
export const runpodIdleMinutes = z.union([z.literal(5), z.literal(15), z.literal(30), z.null()]);
export const runpodSessionMinutes = z.union([z.literal(60), z.literal(120)]);
export const runpodStart = z.object({
  profile: runpodKind,
  idleMinutes: runpodIdleMinutes,
  maxMinutes: runpodSessionMinutes,
});
export type RunpodStart = z.infer<typeof runpodStart>;
export const runpodPhase = z.enum(["disabled", "off", "starting", "ready", "busy", "stopping", "error"]);

const metricMs = z.number().int().nonnegative().max(7_200_000);
export const runpodMetrics = z.object({
  workflowSha256: z.string().regex(/^[a-f0-9]{64}$/),
  revision: z.string().regex(/^[a-f0-9]{40}$/),
  seeds: z.array(z.number().int().nonnegative().max(2 ** 48 - 1)).min(1).max(2),
  executionMs: metricMs,
  video: videoOutput.optional(),
  stagedForRecovery: z.boolean().optional(),
  toFirstStepMs: metricMs.optional(),
  samplingSpanMs: metricMs.optional(),
  postSamplingMs: metricMs.optional(),
  durableImportMs: metricMs.optional(),
  decodeSpanMs: metricMs.optional(),
  sampledPeakVramMiB: z.number().int().positive().max(1_000_000).optional(),
});
export type RunpodMetrics = z.infer<typeof runpodMetrics>;
export const runpodJob = z.object({
  id: z.uuid(),
  kind: runpodKind,
  phase: z.enum(["queued", "running", "output", "saved", "failed"]),
  metrics: runpodMetrics.optional(),
});
export const runpodStatus = z.object({
  phase: runpodPhase,
  message: z.string().optional(),
  job: runpodJob.nullable().default(null),
  startAvailable: z.boolean().optional(),
  forceStopLease: z.string().regex(/^vesper-d485-[a-f0-9-]{36}$/).optional(),
  videoSpoolReady: z.boolean().optional(),
  acceptsVideoSpool: z.boolean().optional(),
  videoRecipes: z.array(z.string().max(80)).max(32).optional(),
  session: z.object({
    profile: runpodKind,
    stage: z.enum(["checking_models", "starting_comfy", "ready"]),
    cachedPossible: z.boolean(),
    idleMinutes: runpodIdleMinutes,
    idleClosesAtMs: z.number().int().nonnegative().nullable(),
    admissionClosesAtMs: z.number().int().positive(),
    readyFromCreateMs: metricMs.nullable(),
  }).optional(),
});
export type RunpodStatus = z.infer<typeof runpodStatus>;

export const videoHistoryEntry = z.object({
  id: z.uuid(),
  settings: videoSettings,
  mediaDigests: videoMediaDigests,
  metrics: runpodMetrics,
  outputPath: z.string(),
  savedAt: z.iso.datetime(),
});
export type VideoHistoryEntry = z.infer<typeof videoHistoryEntry>;
export const videoHistory = z.object({
  clips: z.array(videoHistoryEntry),
  nextCursor: z.uuid().nullable(),
  pending: z.array(z.object({ id: z.uuid(), prompt: z.string(), createdAt: z.iso.datetime() })),
});
