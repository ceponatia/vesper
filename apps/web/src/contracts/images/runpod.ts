import { z } from "zod";
import { videoMediaDigests, videoOutput, videoSettings } from "./video-lab";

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
  pending: z.array(z.object({ id: z.uuid(), prompt: z.string(), createdAt: z.iso.datetime(), recoverable: z.boolean() })),
});
