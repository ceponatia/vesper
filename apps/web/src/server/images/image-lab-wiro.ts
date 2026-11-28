import { and, eq, sql } from "drizzle-orm";
import type { ImageLabOutcome } from "@vesper/image-system/lab";
import type { ImageModelProfile } from "@vesper/image-system";
import { imageLabComparisonSelectionSchema } from "@/contracts/images/image-lab-comparison";
import { log } from "@/server/log";
import { newId } from "@/lib/ids";
import { deleteWiroTaskFiles } from "../ai";
import { isWiroTaskTerminal } from "../ai/wiro";
import { db, imageLabExperiments } from "../db";
import { imageMeta } from "./asset-storage";
import { ownedImageRow, readOwnedImageBytes } from "./owned-image-reads";

type LabWiroExperiment = Pick<typeof imageLabExperiments.$inferSelect, "id" | "ownerId" | "meta" | "status" | "resultImageId" | "startedAt">;

export function labComparisonSlug(row: Pick<LabWiroExperiment, "meta">): string | null {
  const parsed = imageLabComparisonSelectionSchema.safeParse(imageMeta(row.meta).comparisonModelSlug);
  return parsed.success ? parsed.data : null;
}

export const labWiroReceipt = sql`${imageLabExperiments.meta} ->> 'wiroTask'`;

/** Persist the send fence before handing control to the provider transport. */
export const labWiroStarted = sql`${imageLabExperiments.meta}->'wiroSubmissionStarted' = 'true'::jsonb`;

export async function claimLabWiroSubmission(row: LabWiroExperiment): Promise<boolean> {
  const [updated] = await db().update(imageLabExperiments)
    .set({ meta: sql`${imageLabExperiments.meta} || '{"wiroSubmissionStarted":true}'::jsonb` })
    .where(and(eq(imageLabExperiments.id, row.id), eq(imageLabExperiments.ownerId, row.ownerId),
      eq(imageLabExperiments.status, "running"), sql`(${labWiroStarted}) IS NOT TRUE`, sql`${labWiroReceipt} IS NULL`))
    .returning({ id: imageLabExperiments.id });
  return updated !== undefined;
}

export function labComparisonProfile(modelId: string): ImageModelProfile {
  return {
    id: "image-lab/portrait-comparison",
    imageModelId: modelId,
    key: "portrait-comparison",
    label: "Portrait comparison",
    task: "item",
    operation: "edit",
    promptStrategy: "instruction_edit",
    referencePolicy: { allowedRoles: ["identity"], requiredRoles: ["identity"], roleOrder: ["identity"], identityStrategy: "canonical_only" },
    controlDefaults: { seedPolicy: "caller" },
    providerOverrides: {},
    timeoutMs: 5 * 60_000,
    enabled: true,
    isDefault: false,
    builtin: false,
    sort: 0,
  };
}

export async function recordLabWiroTask(row: LabWiroExperiment, token: string, taskId: string, detail: { sourceImageId?: string; outcome: ImageLabOutcome }): Promise<boolean> {
  try {
    const [updated] = await db().update(imageLabExperiments)
      .set({ meta: sql`${imageLabExperiments.meta} || jsonb_build_object('wiroTask', ${token}::text, 'wiroTaskId', ${taskId}::text, 'wiroOriginalShape', ${JSON.stringify(detail)}::jsonb)` })
      .where(and(eq(imageLabExperiments.id, row.id), eq(imageLabExperiments.ownerId, row.ownerId),
        eq(imageLabExperiments.status, "running"), labWiroStarted, sql`${labWiroReceipt} IS NULL`))
      .returning({ id: imageLabExperiments.id });
    return updated !== undefined;
  } catch {
    log.error("images", "Vesper could not record a Wiro Lab task", { experimentId: row.id });
    return false;
  }
}

/** The complete, committed Lab output must resolve through its canonical storage path first. */
export async function cleanImportedLabWiroTask(row: LabWiroExperiment): Promise<boolean> {
  const token = imageMeta(row.meta).wiroTask;
  if (typeof token !== "string") return true;
  if (row.status !== "succeeded" || !row.resultImageId) return false;
  try {
    const image = await ownedImageRow(row.resultImageId, row.ownerId);
    if (image?.status !== "ready" || image.kind !== "lab_output" ||
        imageMeta(image.meta).imageLabExperimentId !== row.id) return false;
    const bytes = await readOwnedImageBytes(image.id, row.ownerId);
    if (image.bytes <= 0 || bytes?.length !== image.bytes || !(await deleteWiroTaskFiles(token))) return false;
    await db().update(imageLabExperiments).set({ meta: sql`${imageLabExperiments.meta} - 'wiroTask' - 'wiroTaskId' - 'wiroSubmissionStarted' - 'wiroOriginalShape'` })
      .where(and(eq(imageLabExperiments.id, row.id), eq(imageLabExperiments.ownerId, row.ownerId), sql`${labWiroReceipt} = ${token}`));
    return true;
  } catch {
    log.warn("images", "Wiro Lab cleanup is pending", { experimentId: row.id });
    return false;
  }
}

/** Only an explicit transport refusal can retire an unacknowledged send fence. */
export async function clearUnsentLabWiroSubmission(row: LabWiroExperiment): Promise<void> {
  await db().update(imageLabExperiments)
    .set({ meta: sql`${imageLabExperiments.meta} - 'wiroSubmissionStarted'` })
    .where(and(eq(imageLabExperiments.id, row.id), eq(imageLabExperiments.ownerId, row.ownerId),
      eq(imageLabExperiments.status, "running"), labWiroStarted, sql`${labWiroReceipt} IS NULL`));
}

export const LAB_WIRO_STALE_MS = 10 * 60_000;

export function labWiroRecoveryState(row: LabWiroExperiment): "available" | "recovering" | "unavailable" | null {
  if (!labComparisonSlug(row) || row.resultImageId || (row.status !== "running" && row.status !== "failed")) return null;
  const meta = imageMeta(row.meta);
  if (typeof meta.wiroTask !== "string" || typeof meta.wiroTaskId !== "string") {
    return row.status === "failed" && meta.wiroSubmissionStarted === true ? "unavailable" : null;
  }
  const staleBefore = Date.now() - LAB_WIRO_STALE_MS;
  // Unlike recovery, discard may already have sent an irreversible request.
  // A clock timeout cannot make its receipt safe to recover or discard again.
  if (typeof meta.wiroDiscardClaim === "string") return "unavailable";
  if (typeof meta.wiroRecoveryClaim === "string" && typeof meta.wiroRecoveryAt === "number" &&
      meta.wiroRecoveryAt > staleBefore) return "recovering";
  if (row.status === "running" && (!row.startedAt || row.startedAt.getTime() > staleBefore)) return null;
  return "available";
}

/** Owner Delete is an explicit discard decision, but only for a known terminal task. */
export async function discardFailedLabWiroTask(row: LabWiroExperiment): Promise<boolean> {
  const meta = imageMeta(row.meta);
  if (row.status !== "failed" || row.resultImageId || meta.wiroRecoveryClaim !== undefined ||
      labWiroRecoveryState(row) !== "available" ||
      typeof meta.wiroTask !== "string" || typeof meta.wiroTaskId !== "string") return false;
  const claim = newId();
  const marker = { wiroDiscardClaim: claim, wiroDiscardAt: Date.now() };
  const scope = and(eq(imageLabExperiments.id, row.id), eq(imageLabExperiments.ownerId, row.ownerId),
    eq(imageLabExperiments.status, "failed"));
  const [locked] = await db().update(imageLabExperiments)
    .set({ meta: sql`${imageLabExperiments.meta} || ${JSON.stringify(marker)}::jsonb` })
    .where(and(scope, sql`${imageLabExperiments.meta} = ${JSON.stringify(row.meta)}::jsonb`))
    .returning({ id: imageLabExperiments.id });
  if (!locked) return false;

  const claimed = and(scope, sql`${imageLabExperiments.meta}->>'wiroDiscardClaim' = ${claim}`);
  let deletionAttempted = false;
  try {
    if (!(await isWiroTaskTerminal(meta.wiroTask, meta.wiroTaskId))) return false;
    deletionAttempted = true;
    if (!(await deleteWiroTaskFiles(meta.wiroTask))) return false;
    const [removed] = await db().delete(imageLabExperiments).where(claimed).returning({ id: imageLabExperiments.id });
    return removed !== undefined;
  } catch {
    log.warn("images", "Wiro Lab discard is pending", { experimentId: row.id });
    return false;
  } finally {
    // Release only if the provider file deletion never left this process.
    // After the attempt, retain the fence unless the experiment was removed.
    if (!deletionAttempted) {
      await db().update(imageLabExperiments)
        .set({ meta: sql`${imageLabExperiments.meta} - 'wiroDiscardClaim' - 'wiroDiscardAt'` })
        .where(claimed);
    }
  }
}
