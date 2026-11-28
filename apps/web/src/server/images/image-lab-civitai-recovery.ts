import { and, eq, sql } from "drizzle-orm";
import { newId } from "@/lib/ids";
import { db, imageLabExperiments } from "../db";
import {
  hasOriginalCivitaiWorkflow,
  labCivitaiRecoveryState,
  readEvaluationCivitaiCheckpoint,
  readOriginalCivitaiEvaluationImage,
} from "./evaluation-civitai-checkpoint";
import { storeLabRender } from "./image-lab-render";
import { ownedExperiment } from "./image-lab-store";

type RecoveryClaim = { experimentId: string; ownerId: string; token: string };

/** Compare against the snapshot observed by this owner; competing workers cannot both take it. */
export async function claimImageLabCivitaiRecovery(experimentId: string, ownerId: string): Promise<
  { ok: true; claim: RecoveryClaim } | { ok: false; reason: "not_found" | "unavailable" }
> {
  const row = await ownedExperiment(experimentId, ownerId);
  if (!row) return { ok: false, reason: "not_found" };
  const receipt = readEvaluationCivitaiCheckpoint(row.civitaiCheckpoint);
  if (!receipt || labCivitaiRecoveryState(row) !== "available") return { ok: false, reason: "unavailable" };
  const token = newId();
  const [claimed] = await db().update(imageLabExperiments)
    .set({ civitaiCheckpoint: { ...receipt, recoveryTaken: true, recovery: { claim: token, at: Date.now() } } })
    .where(and(eq(imageLabExperiments.id, experimentId), eq(imageLabExperiments.ownerId, ownerId),
      eq(imageLabExperiments.status, row.status),
      sql`${imageLabExperiments.civitaiCheckpoint} = ${JSON.stringify(row.civitaiCheckpoint)}::jsonb`))
    .returning({ id: imageLabExperiments.id });
  return claimed ? { ok: true, claim: { experimentId, ownerId, token } } : { ok: false, reason: "unavailable" };
}

export async function releaseImageLabCivitaiRecovery(claim: RecoveryClaim, notice?: string, unavailable = false) {
  const patch = { ...(notice ? { recoveryNotice: notice } : {}), ...(unavailable ? { unavailable: true } : {}) };
  await db().update(imageLabExperiments)
    .set({
      civitaiCheckpoint: sql`(${imageLabExperiments.civitaiCheckpoint} - 'recovery' - 'recoveryNotice') || ${JSON.stringify(patch)}::jsonb`,
      ...(unavailable ? { status: "failed" as const, failureCode: "image_lab.render_failed", finishedAt: new Date() } : {}),
    })
    .where(and(eq(imageLabExperiments.id, claim.experimentId), eq(imageLabExperiments.ownerId, claim.ownerId),
      sql`${imageLabExperiments.civitaiCheckpoint}->'recovery'->>'claim' = ${claim.token}`));
}

/** No render or budget admission occurs here: only the private receipt can select a provider result. */
export async function recoverImageLabCivitaiOutput(claim: RecoveryClaim) {
  const row = await ownedExperiment(claim.experimentId, claim.ownerId);
  const receipt = readEvaluationCivitaiCheckpoint(row?.civitaiCheckpoint);
  if (!row || row.resultImageId || !receipt || receipt.recovery?.claim !== claim.token ||
      receipt.detail?.kind !== "lab" || !hasOriginalCivitaiWorkflow(receipt.stage)) {
    return { recovered: false };
  }

  try {
    const result = await readOriginalCivitaiEvaluationImage(receipt);
    if (!result.ok) {
      await releaseImageLabCivitaiRecovery(claim, result.error, result.permanent);
      return { recovered: false };
    }
    const stored = await storeLabRender(row, {
      ok: true, image: result.image,
      predictionId: receipt.stage.workflowId, executedVersionId: receipt.stage.versionId,
    }, {
      finalPrompt: receipt.detail.prompt, sourceImageId: receipt.detail.sourceImageId,
      outcome: receipt.detail.outcome, columns: {}, recoveryClaim: claim.token,
    });
    await releaseImageLabCivitaiRecovery(claim, stored.status === "failed" ? "The original image could not be saved. Try recovering it again." : undefined);
    return { recovered: stored.status === "succeeded" };
  } catch {
    await releaseImageLabCivitaiRecovery(claim, "Recovery was interrupted. You can try again without generating a new image.");
    return { recovered: false };
  }
}
