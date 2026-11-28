import { and, eq, sql } from "drizzle-orm";
import type { ImageModelProfile } from "@vesper/image-system";
import { imageLabComparisonSelectionSchema } from "@/contracts/images/image-lab-comparison";
import { log } from "@/server/log";
import { deleteWiroTaskFiles } from "../ai";
import { db, imageLabExperiments } from "../db";
import { imageMeta } from "./asset-storage";
import { ownedImageRow, readOwnedImageBytes } from "./owned-image-reads";

type LabWiroExperiment = Pick<typeof imageLabExperiments.$inferSelect, "id" | "ownerId" | "meta" | "status" | "resultImageId">;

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

export async function recordLabWiroTask(row: LabWiroExperiment, token: string, taskId: string): Promise<boolean> {
  try {
    const [updated] = await db().update(imageLabExperiments)
      .set({ meta: sql`${imageLabExperiments.meta} || jsonb_build_object('wiroTask', ${token}::text, 'wiroTaskId', ${taskId}::text)` })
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
    await db().update(imageLabExperiments).set({ meta: sql`${imageLabExperiments.meta} - 'wiroTask' - 'wiroTaskId' - 'wiroSubmissionStarted'` })
      .where(and(eq(imageLabExperiments.id, row.id), eq(imageLabExperiments.ownerId, row.ownerId), sql`${labWiroReceipt} = ${token}`));
    return true;
  } catch {
    log.warn("images", "Wiro Lab cleanup is pending", { experimentId: row.id });
    return false;
  }
}
