import { z } from "zod";
import { imageProfileTaskSchema, chooseCropPlacement } from "@vesper/image-system/catalog";
import { imageLabOutcomeSchema } from "@vesper/image-system/lab";
import type { RegistryModelRequest } from "@vesper/image-system/server/replicate";
import sharp from "sharp";
import { recoverCivitaiEvaluationOutput } from "../ai";
import { cropToTargetAspect } from "./models";

type ProviderCheckpoint = Parameters<NonNullable<RegistryModelRequest["checkpointCivitai"]>>[0];

const providerCheckpointSchema = z.discriminatedUnion("phase", [
  z.object({ phase: z.literal("queued") }),
  z.object({ phase: z.literal("starting") }),
  z.object({ phase: z.literal("submitted"), workflowId: z.string().min(1), versionId: z.string().optional() }),
  z.object({
    phase: z.literal("output"), workflowId: z.string().min(1), outputId: z.string().min(1),
    versionId: z.string().optional(),
  }),
]);
const detailSchema = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("trial"), prompt: z.string(),
    audit: z.object({ code: z.string(), message: z.string() }).nullable(),
  }),
  z.object({
    kind: z.literal("lab"), prompt: z.string(), sourceImageId: z.string().optional(),
    outcome: imageLabOutcomeSchema.optional(),
  }),
]);

const checkpointSchema = z.object({
  stage: providerCheckpointSchema,
  crop: z.object({ ratio: z.number().positive(), task: imageProfileTaskSchema.optional() }).nullable().optional(),
  detail: detailSchema.optional(),
  recovery: z.object({ claim: z.string(), at: z.number() }).optional(),
  unavailable: z.boolean().optional(),
  recoveryTaken: z.boolean().optional(),
  recoveryNotice: z.string().optional(),
});

export type EvaluationCivitaiCheckpoint = z.infer<typeof checkpointSchema>;
export type EvaluationCivitaiDetail = z.infer<typeof detailSchema>;
export const QUEUED_CIVITAI_CHECKPOINT = { stage: { phase: "queued" } } as const;

/** Per cell/experiment, each transition may be accepted at most once. */
export function priorCivitaiCheckpointPhase(stage: ProviderCheckpoint): "queued" | "starting" | "submitted" {
  switch (stage.phase) {
    case "starting": return "queued";
    case "submitted": return "starting";
    case "output": return "submitted";
  }
}

export function readEvaluationCivitaiCheckpoint(value: unknown): EvaluationCivitaiCheckpoint | null {
  const parsed = checkpointSchema.safeParse(value);
  return parsed.success ? parsed.data : null;
}

export function hasOriginalCivitaiWorkflow(
  stage: EvaluationCivitaiCheckpoint["stage"],
): stage is Extract<ProviderCheckpoint, { workflowId: string }> {
  return stage.phase === "submitted" || stage.phase === "output";
}

export async function readOriginalCivitaiEvaluationImage(checkpoint: EvaluationCivitaiCheckpoint) {
  const { stage, crop } = checkpoint;
  if (!hasOriginalCivitaiWorkflow(stage)) {
    return { ok: false as const, permanent: true, error: "Civitai acceptance could not be confirmed. No replacement was submitted." };
  }
  const result = await recoverCivitaiEvaluationOutput({
    workflowId: stage.workflowId,
    ...(stage.phase === "output" ? { outputId: stage.outputId } : {}),
  });
  if (!result.ok || !crop) return result;
  try {
    const { width, height } = await sharp(result.image).metadata();
    if (!width || !height) return result;
    const placement = chooseCropPlacement({
      task: crop.task, outputWidth: width, outputHeight: height, targetRatio: crop.ratio, focal: null,
    });
    return { ok: true as const, image: await cropToTargetAspect(result.image, crop.ratio, placement) };
  } catch {
    // Identical to initial settlement: a crop failure retains the original bytes.
    return result;
  }
}

// Covers preflight, submit, polling, and output download with margin.
export const LAB_CIVITAI_RECOVERY_STALE_MS = 40 * 60_000;

export function labCivitaiRecoveryState(row: {
  status: string;
  startedAt: Date | null;
  resultImageId: string | null;
  civitaiCheckpoint: unknown;
}): "available" | "recovering" | "unavailable" | null {
  const checkpoint = readEvaluationCivitaiCheckpoint(row.civitaiCheckpoint);
  if (row.resultImageId || !checkpoint || checkpoint.detail?.kind !== "lab") return null;
  if (checkpoint.unavailable) return "unavailable";
  const cutoff = Date.now() - LAB_CIVITAI_RECOVERY_STALE_MS;
  if (checkpoint.recovery && checkpoint.recovery.at > cutoff) return "recovering";
  const stale = row.status === "running" && row.startedAt !== null && row.startedAt.getTime() <= cutoff;
  if (row.status !== "failed" && !stale && !(row.status === "running" && checkpoint.recoveryTaken)) return null;
  return hasOriginalCivitaiWorkflow(checkpoint.stage) ? "available" : "unavailable";
}
