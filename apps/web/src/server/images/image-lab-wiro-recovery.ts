import { and, eq, inArray, isNull, notExists, sql } from "drizzle-orm";
import { imageLabOutcomeSchema } from "@vesper/image-system/lab";
import { newId } from "@/lib/ids";
import { recoverWiroTaskImage } from "../ai/wiro";
import { db, imageLabExperiments, jobs } from "../db";
import { imageMeta } from "./asset-storage";
import { storeLabRender } from "./image-lab-render";
import { ownedExperiment } from "./image-lab-store";
import { cleanImportedLabWiroTask, LAB_WIRO_STALE_MS, labWiroRecoveryState } from "./image-lab-wiro";

type WiroRecoveryClaim = { experimentId: string; ownerId: string; token: string };

export async function claimImageLabWiroRecovery(experimentId: string, ownerId: string): Promise<
  { ok: true; claim: WiroRecoveryClaim } | { ok: false; reason: "not_found" | "unavailable" }
> {
  const row = await ownedExperiment(experimentId, ownerId);
  if (!row) return { ok: false, reason: "not_found" };
  if (labWiroRecoveryState(row) !== "available") return { ok: false, reason: "unavailable" };
  const token = newId();
  const patch = { wiroRecoveryClaim: token, wiroRecoveryAt: Date.now(), wiroRecoveryTaken: true };
  const cutoff = new Date(Date.now() - LAB_WIRO_STALE_MS);
  const active = db().select({ id: jobs.id }).from(jobs).where(and(eq(jobs.ownerId, ownerId),
    eq(jobs.type, "lab_image"), inArray(jobs.status, ["queued", "running"]),
    sql`${jobs.payload}->>'experimentId' = ${experimentId}`, sql`${jobs.heartbeatAt} > ${cutoff.toISOString()}::timestamptz`));
  const [claimed] = await db().update(imageLabExperiments)
    .set({ meta: sql`(${imageLabExperiments.meta} - 'wiroRecoveryNotice') || ${JSON.stringify(patch)}::jsonb` })
    .where(and(eq(imageLabExperiments.id, experimentId), eq(imageLabExperiments.ownerId, ownerId),
      eq(imageLabExperiments.status, row.status), isNull(imageLabExperiments.resultImageId),
      sql`${imageLabExperiments.meta} = ${JSON.stringify(row.meta)}::jsonb`, notExists(active)))
    .returning({ id: imageLabExperiments.id });
  return claimed ? { ok: true, claim: { experimentId, ownerId, token } } : { ok: false, reason: "unavailable" };
}

export async function releaseImageLabWiroRecovery(claim: WiroRecoveryClaim, notice?: string): Promise<void> {
  const patch = notice ? { wiroRecoveryNotice: notice } : {};
  await db().update(imageLabExperiments)
    .set({ meta: sql`(${imageLabExperiments.meta} - 'wiroRecoveryClaim' - 'wiroRecoveryAt') || ${JSON.stringify(patch)}::jsonb` })
    .where(and(eq(imageLabExperiments.id, claim.experimentId), eq(imageLabExperiments.ownerId, claim.ownerId),
      sql`${imageLabExperiments.meta}->>'wiroRecoveryClaim' = ${claim.token}`));
}

export async function recoverImageLabWiroOutput(claim: WiroRecoveryClaim): Promise<{ recovered: boolean }> {
  const row = await ownedExperiment(claim.experimentId, claim.ownerId);
  const meta = imageMeta(row?.meta);
  if (!row || row.resultImageId || meta.wiroRecoveryClaim !== claim.token ||
      typeof meta.wiroTask !== "string" || typeof meta.wiroTaskId !== "string") return { recovered: false };
  try {
    const result = await recoverWiroTaskImage(meta.wiroTaskId, meta.wiroTask);
    if (!result.ok) {
      await releaseImageLabWiroRecovery(claim, result.error);
      return { recovered: false };
    }
    const original = imageMeta(meta.wiroOriginalShape);
    const outcome = imageLabOutcomeSchema.safeParse(original.outcome);
    const stored = await storeLabRender(row, { ok: true, image: result.image }, {
      finalPrompt: row.finalPrompt ?? row.instruction,
      sourceImageId: typeof original.sourceImageId === "string" ? original.sourceImageId : undefined,
      outcome: outcome.success ? outcome.data : undefined,
      columns: {}, recoveryClaim: claim.token,
    });
    await releaseImageLabWiroRecovery(claim, stored.status === "succeeded" ? undefined : "The original Wiro image could not be saved. Try recovering it again.");
    if (stored.status === "succeeded") {
      const settled = await ownedExperiment(row.id, row.ownerId);
      if (settled) await cleanImportedLabWiroTask(settled);
    }
    return { recovered: stored.status === "succeeded" };
  } catch {
    await releaseImageLabWiroRecovery(claim, "Recovery was interrupted. You can try again without generating a new image.");
    return { recovered: false };
  }
}
