import { and, asc, eq, inArray, isNotNull, isNull, lte, ne, or, sql } from "drizzle-orm";
import { log } from "@/server/log";
import { deleteWiroTaskFiles, hasWiro, isWiroTaskTerminal, recoverWiroTaskImage } from "../ai/wiro";
import { db, imageProviderTasks, images } from "../db";
import { mergeMetaSql, readImageBytes, type ImageRowExecutor } from "./asset-storage";

/** Public-safe offer marker: only the private ledger contains provider task identifiers. */
export const WIRO_OUTPUT_OFFER_KEY = "wiroOutputOffered";
export const WIRO_SUBMISSION_STARTED = "wiroSubmissionStarted";
const CLEANUP_RETRY_MS = 15 * 60_000;
const TRACKED_IMAGE_KINDS = ["avatar", "portrait_variant", "reference_view", "scene", "entity", "chat_look", "chat_place"] as const;
const LINK_REQUIRED_KINDS: ReadonlySet<typeof images.$inferSelect.kind> = new Set(["reference_view", "entity", "chat_look", "chat_place"]);

export function requiresProviderPublication(kind: typeof images.$inferSelect.kind): boolean {
  return LINK_REQUIRED_KINDS.has(kind);
}

/** In-place retries cannot submit another task for the same asset, even after an ambiguous HTTP response. */
export async function claimWiroPortraitSubmission(imageId: string): Promise<string | undefined> {
  const [row] = await db().update(images).set({ meta: mergeMetaSql({ [WIRO_SUBMISSION_STARTED]: true }) })
    .where(and(
      eq(images.id, imageId),
      eq(images.status, "pending"),
      inArray(images.kind, [...TRACKED_IMAGE_KINDS]),
      sql`(${images.meta} -> ${WIRO_SUBMISSION_STARTED}::text) IS DISTINCT FROM 'true'::jsonb`,
    ))
    .returning({ ownerId: images.ownerId });
  return row?.ownerId;
}

/** Persist before polling. If the image was removed meanwhile, keep the receipt for terminal discard. */
export async function recordPortraitWiroTask(imageId: string, ownerId: string, token: string, taskId: string): Promise<boolean> {
  try {
    return await db().transaction(async (tx) => {
      const [recorded] = await tx.insert(imageProviderTasks)
        .values({ imageId, ownerId, token, taskId, provider: "wiro", nextCleanupAt: new Date(Date.now() + CLEANUP_RETRY_MS) }).onConflictDoNothing()
        .returning({ imageId: imageProviderTasks.imageId });
      if (!recorded) return false;
      const [row] = await tx.update(images).set({ meta: mergeMetaSql({ [WIRO_OUTPUT_OFFER_KEY]: true }) })
        .where(and(eq(images.id, imageId), eq(images.ownerId, ownerId), eq(images.status, "pending"),
          inArray(images.kind, [...TRACKED_IMAGE_KINDS])))
        .returning({ id: images.id });
      return row !== undefined;
    });
  } catch {
    // SQL errors can carry bound parameters, including the private Wiro token.
    // Never propagate those errors to render diagnostics or poll without a receipt.
    log.warn("images", "Could not record the private provider task receipt", { imageId });
    return false;
  }
}

/** Shared submission fence and private receipt writer for tracked image lanes. */
export async function trackWiroImageSubmission(imageId: string) {
  const ownerId = await claimWiroPortraitSubmission(imageId);
  return ownerId ? (token: string, taskId: string) => recordPortraitWiroTask(imageId, ownerId, token, taskId) : null;
}

export async function recoverPortraitWiroImage(imageId: string, ownerId: string) {
  const [task] = await db().select({ taskId: imageProviderTasks.taskId, token: imageProviderTasks.token })
    .from(imageProviderTasks).where(and(eq(imageProviderTasks.imageId, imageId), eq(imageProviderTasks.ownerId, ownerId),
      eq(imageProviderTasks.provider, "wiro")));
  return task
    ? recoverWiroTaskImage(task.taskId, task.token)
    : { ok: false as const, permanent: true, error: "The original Wiro task is no longer available" };
}

/** Same transaction as linking a finalized reference view or entity to its imported asset. */
export async function linkImportedProviderTask(tx: ImageRowExecutor, originalId: string, ownerId: string, importedId: string): Promise<void> {
  await tx.update(imageProviderTasks).set({ importedImageId: importedId, nextCleanupAt: new Date() })
    .where(and(eq(imageProviderTasks.imageId, originalId), eq(imageProviderTasks.ownerId, ownerId)));
}

async function readAsset(imageId: string, ownerId: string) {
  const [row] = await db().select({ id: images.id, ownerId: images.ownerId, path: images.path, status: images.status, bytes: images.bytes, kind: images.kind })
    .from(images).where(and(eq(images.id, imageId), eq(images.ownerId, ownerId)));
  return row;
}

type Task = typeof imageProviderTasks.$inferSelect;

async function cleanup(task: Task): Promise<void> {
  const installedId = task.importedImageId ?? task.imageId;
  const row = await readAsset(installedId, task.ownerId);
  if (row) {
    // A pending or failed original retains its provider files for recovery.
    if (requiresProviderPublication(row.kind) && task.importedImageId === null) return;
    if (row.status !== "ready" || row.bytes <= 0 || (await readImageBytes(row))?.length !== row.bytes) return;
  } else {
    // Local deletion/retention is the discard decision. Do not delete files
    // from a timed-out task that may still finish or create more outputs.
    if (!(await isWiroTaskTerminal(task.token, task.taskId))) return;
    // A reference recovery may have committed a replacement since the sweep
    // snapshot. Recheck the receipt and target before using the discard path.
    const [current] = await db().select({ importedImageId: imageProviderTasks.importedImageId })
      .from(imageProviderTasks).where(eq(imageProviderTasks.imageId, task.imageId));
    if (!current || current.importedImageId !== task.importedImageId || await readAsset(installedId, task.ownerId)) return;
  }
  if (!(await deleteWiroTaskFiles(task.token))) return;
  await db().transaction(async (tx) => {
    const [removed] = await tx.delete(imageProviderTasks).where(and(
      eq(imageProviderTasks.imageId, task.imageId),
      eq(imageProviderTasks.ownerId, task.ownerId),
      eq(imageProviderTasks.taskId, task.taskId),
      task.importedImageId === null ? isNull(imageProviderTasks.importedImageId) : eq(imageProviderTasks.importedImageId, task.importedImageId),
    )).returning({ imageId: imageProviderTasks.imageId });
    if (!removed) return;
    await tx.update(images).set({ meta: mergeMetaSql({}, [WIRO_OUTPUT_OFFER_KEY]) })
      .where(and(eq(images.id, task.imageId), eq(images.ownerId, task.ownerId)));
  });
}

/** Non-fatal after import, with a bounded maintenance retry for abandoned or failed cleanup. */
export async function cleanupImageProviderTasks(imageId?: string): Promise<void> {
  if (!hasWiro()) return;
  try {
    const now = new Date();
    const due = await db().select().from(imageProviderTasks)
      .leftJoin(images, eq(images.id, imageProviderTasks.imageId))
      .where(and(
        eq(imageProviderTasks.provider, "wiro"),
        imageId !== undefined ? eq(imageProviderTasks.imageId, imageId) : and(
          lte(imageProviderTasks.nextCleanupAt, now),
          or(isNull(images.id), and(eq(images.status, "ready"), ...Array.from(LINK_REQUIRED_KINDS, (kind) => ne(images.kind, kind))),
            isNotNull(imageProviderTasks.importedImageId)),
        ),
      ))
      .orderBy(asc(imageProviderTasks.nextCleanupAt))
      .limit(imageId !== undefined ? 1 : 10);
    await Promise.all(due.map(async ({ image_provider_tasks: task }) => {
      const [claimed] = await db().update(imageProviderTasks)
        .set({ nextCleanupAt: new Date(now.getTime() + CLEANUP_RETRY_MS) })
        .where(and(eq(imageProviderTasks.imageId, task.imageId), eq(imageProviderTasks.nextCleanupAt, task.nextCleanupAt)))
        .returning();
      if (claimed) await cleanup(claimed);
    }));
  } catch {
    log.warn("images", "Provider file cleanup is still pending");
  }
}
