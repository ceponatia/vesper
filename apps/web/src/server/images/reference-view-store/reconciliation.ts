import { WIRO_OUTPUT_OFFER_KEY } from "../image-provider-tasks";
import fs from "node:fs/promises";
import { and, desc, eq, inArray, lt, sql } from "drizzle-orm";
import { z } from "zod";
import { parseOrNull } from "@/lib/parse";
import { characterReferenceViews, characters, db, images, jobs, JOB_STALE_MS } from "../../db";
import {
  failImage,
  failureStamp,
  imageMeta,
  mergeMetaSql,
  reclaimAbandonedRenderRows,
  type ImageRow,
} from "../asset-storage";
import { paidOutputOffer } from "../paid-output";
import { absoluteImagePath } from "../paths";
import { log } from "@/server/log";
import { type ReferenceViewTransaction, withReferenceViewLock } from "./lock";
import { payloadLeases, liveReferenceViewLeaseJobs } from "./leases";

// Settle abandoned attempts and missing files without discarding live leases or offers.

export const REFERENCE_VIEW_LEASE_EXPIRED = "images.reference_views.lease_expired";

/**
 * Fail every expired build job for this character, then every pending attempt
 * no live lease owns — under the character lock, on its transaction. An
 * abandoned attempt ends one of three ways, by what its render's own row says
 * ({@link abandonedViewRenders}):
 *
 * - the render still holds a live render lease: it is running, so the attempt
 *   stays `pending` and the next read judges it again;
 * - the render was paid for and its output never arrived — it recorded both
 *   ids before downloading, or failed undelivered before its build could say
 *   so: the attempt fails LINKED to that row, as `failReferenceView` would
 *   leave it, and the slot projects `recoverable`;
 * - anything else: the attempt fails with no link, retryable.
 *
 * Returns how many attempts it failed.
 */
export async function reconcileReferenceViewLeasesInTransaction(
  tx: ReferenceViewTransaction,
  characterId: string,
  now: Date,
): Promise<number> {
  const cutoff = new Date(now.getTime() - JOB_STALE_MS);
  await tx
    .update(jobs)
    .set({
      status: "failed",
      error: "reference view lease expired before the job settled",
      finishedAt: now,
    })
    .where(and(
      eq(jobs.type, "reference_views"),
      inArray(jobs.status, ["queued", "running"]),
      lt(jobs.heartbeatAt, cutoff),
      sql`${jobs.payload} ->> 'characterId' = ${characterId}`,
    ));

  const liveJobs = await liveReferenceViewLeaseJobs(tx, characterId, now);
  const leasedAttempts = new Set(liveJobs.flatMap((job) => payloadLeases(job.payload).flatMap((lease) =>
    lease.attemptId === null ? [] : [lease.attemptId],
  )));
  const pending = await tx
    .select({ id: characterReferenceViews.id })
    .from(characterReferenceViews)
    .where(and(
      eq(characterReferenceViews.characterId, characterId),
      eq(characterReferenceViews.current, true),
      eq(characterReferenceViews.status, "pending"),
    ));
  const orphaned = pending.filter((row) => !leasedAttempts.has(row.id)).map((row) => row.id);
  if (orphaned.length === 0) return 0;
  const renders = await abandonedViewRenders(tx, characterId, orphaned, now);
  const cleared: string[] = [];
  let linked = 0;
  for (const attemptId of orphaned) {
    let render = renders.get(attemptId);
    // The render itself still beats its own lease: it is running, so the
    // attempt stays pending — building — until that lease lapses or the render
    // settles, exactly as the image sweep never fails a live render's row.
    if (render?.status === "pending") continue;
    if (render?.status === "ready" && imageMeta(render.meta)[WIRO_OUTPUT_OFFER_KEY] === true) {
      // The worker imported bytes but died before linking this slot. Wiro
      // cleanup waits for that link, so offer recovery from the same task.
      const [interrupted] = await tx.update(images)
        .set({ status: "failed", meta: mergeMetaSql(failureStamp(REFERENCE_VIEW_RENDER_ABANDONED_ERROR, now)) })
        .where(and(eq(images.id, render.id), eq(images.status, "ready")))
        .returning({ id: images.id, status: images.status, meta: images.meta });
      render = interrupted;
    }
    if (render === undefined || paidOutputOffer(render).state !== "on_offer") {
      cleared.push(attemptId);
      continue;
    }
    // The render was paid for and its output never arrived: the attempt fails
    // linked to that render's row, with the upstream lineage it actually sent,
    // exactly as `failReferenceView` leaves an ordinary undelivered failure —
    // so the slot projects `recoverable` and Build never pays for it again.
    const sentUpstream = sentUpstreamLineage(render.meta);
    await tx
      .update(characterReferenceViews)
      .set({
        status: "failed",
        imageId: render.id,
        ...(sentUpstream === undefined ? {} : { upstreamViewId: sentUpstream }),
        failureCode: REFERENCE_VIEW_LEASE_EXPIRED,
        failureMessage: imageMeta(render.meta)[WIRO_OUTPUT_OFFER_KEY] === true
          ? "The previous build was interrupted. Recover the existing Wiro image without generating it again."
          : REFERENCE_VIEW_INTERRUPTED_PAID_MESSAGE,
      })
      .where(and(eq(characterReferenceViews.id, attemptId), eq(characterReferenceViews.status, "pending")));
    linked += 1;
  }
  if (cleared.length > 0) {
    await tx
      .update(characterReferenceViews)
      .set({
        status: "failed",
        // An abandoned attempt with no paid output to offer keeps no link: its
        // render never ran, never succeeded, or is already gone.
        imageId: null,
        failureCode: REFERENCE_VIEW_LEASE_EXPIRED,
        failureMessage: "The previous build was interrupted. This slot is ready to retry.",
      })
      .where(and(inArray(characterReferenceViews.id, cleared), eq(characterReferenceViews.status, "pending")));
  }
  return cleared.length + linked;
}

/**
 * The stored failure message of an attempt whose build died after its render
 * was paid for, while the output was still downloading. True whether or not the
 * output can still be recovered: while it can, the slot projects `recoverable`.
 *
 * It names `civitai_output_undelivered` exactly as an ordinary undelivered
 * failure's message does, because that is what the output is, and because the
 * studio reads the code in the stored message to tell an offer that has since
 * lapsed — withdrawn, gone with the failed row, or stale — from an ordinary
 * failure, and says so instead of this text.
 */
const REFERENCE_VIEW_INTERRUPTED_PAID_MESSAGE =
  "The previous build was interrupted while its paid image was downloading (civitai_output_undelivered).";

/** The failure an abandoned view render's own row records when reconciliation reclaims it. */
const REFERENCE_VIEW_RENDER_ABANDONED_ERROR = "render abandoned with its reference view build; reclaimed on read";

/** One view render's row, as reconciliation reads it. */
type ViewRenderRow = Pick<ImageRow, "id" | "status" | "meta">;

/**
 * The render rows of attempts whose build lease expired, by attempt id, each
 * settled as far as the build's death allows.
 *
 * A view render's row names its attempt (`meta.referenceView.attemptId`, written
 * when the build reserves it), so this needs no link on the pending attempt. A
 * render row still `pending` is reclaimed here, on the caller's transaction,
 * through the image sweep's own guarded shape (`reclaimAbandonedRenderRows`) —
 * the build that ran it is gone, so its silence is not waited on for the next
 * scheduled sweep — unless the row still holds a live render lease, which
 * leaves it `pending`. The reclaim keeps `meta.render`, so a render that
 * recorded its paid output's ids before it downloaded now offers that output.
 */
async function abandonedViewRenders(
  tx: ReferenceViewTransaction,
  characterId: string,
  attemptIds: readonly string[],
  now: Date,
): Promise<Map<string, ViewRenderRow>> {
  // Owner-, kind- and entity-scoped like every asset read here: the character's
  // owner owns its views' renders.
  const [character] = await tx.select({ ownerId: characters.ownerId }).from(characters).where(eq(characters.id, characterId)).limit(1);
  if (character === undefined) return new Map();
  const attemptKey = sql<string>`(${images.meta} -> 'referenceView' ->> 'attemptId')`;
  const rows = await tx
    .select({ id: images.id, status: images.status, meta: images.meta, attemptId: attemptKey })
    .from(images)
    .where(and(
      eq(images.ownerId, character.ownerId),
      eq(images.kind, "reference_view"),
      eq(images.entityKind, "character"),
      eq(images.entityId, characterId),
      inArray(attemptKey, [...attemptIds]),
    ))
    .orderBy(desc(images.createdAt));
  const byAttempt = new Map<string, ViewRenderRow>();
  // One render per attempt; were there ever more, the newest is the one that ran last.
  for (const row of rows) {
    if (!byAttempt.has(row.attemptId)) byAttempt.set(row.attemptId, { id: row.id, status: row.status, meta: row.meta });
  }
  const pendingIds = [...byAttempt.values()].filter((row) => row.status === "pending").map((row) => row.id);
  const reclaimed = new Map(
    (await reclaimAbandonedRenderRows(tx, pendingIds, REFERENCE_VIEW_RENDER_ABANDONED_ERROR, now)).map((row) => [row.id, row]),
  );
  for (const imageId of reclaimed.keys()) {
    log.warn("images", "abandoned reference view render marked failed", { characterId, imageId });
  }
  return new Map([...byAttempt].map(([attemptId, row]) => [attemptId, reclaimed.get(row.id) ?? row]));
}

/** What a view render's row says it sent upstream (`meta.referenceView.upstream`, recorded only when sent). */
const renderedViewMetaSchema = z.object({
  referenceView: z.object({
    upstream: z.object({ lineageId: z.string().min(1) }).optional(),
  }),
});

/**
 * The upstream lineage a view render actually sent, read off its own row: the
 * lineage when the render recorded one, null when it recorded a view meta with
 * none — it sent no upstream — and undefined when the meta is unreadable, which
 * leaves the reservation's record standing.
 */
function sentUpstreamLineage(meta: unknown): string | null | undefined {
  const parsed = parseOrNull(renderedViewMetaSchema, meta);
  if (parsed === null) return undefined;
  return parsed.referenceView.upstream?.lineageId ?? null;
}

/** Reconcile expired leases and their abandoned pending attempts under the character lock. */
export function reconcileExpiredReferenceViewWork(characterId: string, now: Date = new Date()): Promise<number> {
  return withReferenceViewLock(characterId, (tx) => reconcileReferenceViewLeasesInTransaction(tx, characterId, now));
}

/** The error a lost view file settles its asset with — the image sweep's transition, on read. */
export const REFERENCE_VIEW_LOST_FILE_ERROR = "ready row lost its file; reclaimed on read";

/**
 * Whether a stored image's file is GONE — not merely unreadable for a moment.
 * Only a missing file (`ENOENT`) settles an asset: a transient read error must
 * never turn an approved view into a failed one, and a path that is not
 * canonical is left for the sweep to judge.
 */
async function imageFileGone(image: { id: string; ownerId: string; path: string }): Promise<boolean> {
  try {
    await fs.stat(absoluteImagePath(image));
    return false;
  } catch (error) {
    return error instanceof Error && "code" in error && error.code === "ENOENT";
  }
}

/**
 * Settle one view asset whose file is gone exactly as `image_sweep` settles a
 * ready row that lost its file — `failImage`, which stamps the failure time
 * retention reads — instead of waiting for the next scheduled pass.
 *
 * The sheet reads an asset's row status, so a view whose bytes vanished would
 * otherwise go on reading `approved`: every build of the views made from it
 * would be charged, find no bytes to send, and render nothing, and Build would
 * offer them again. Once the asset is failed the view reads stale and its
 * dependents wait, as for any upstream that is no longer approved.
 *
 * Owner-scoped and kind-scoped; true when it settled the asset. Never throws.
 */
export async function failLostReferenceViewAsset(imageId: string, ownerId: string): Promise<boolean> {
  try {
    const [asset] = await db()
      .select({ id: images.id, ownerId: images.ownerId, path: images.path, status: images.status })
      .from(images)
      .where(and(eq(images.id, imageId), eq(images.ownerId, ownerId), eq(images.kind, "reference_view")))
      .limit(1);
    if (asset?.status !== "ready" || !(await imageFileGone(asset))) return false;
    await failImage(asset.id, REFERENCE_VIEW_LOST_FILE_ERROR);
    log.warn("images", "reference view lost its file; marked failed", { imageId: asset.id });
    return true;
  } catch (error) {
    log.warn("images", "a lost reference view file could not be settled", {
      imageId,
      error: String(error).slice(0, 300),
    });
    return false;
  }
}

/**
 * Settle every CURRENT view of one character whose file is gone — the read-time
 * repair the sheet runs beside lease reconciliation, so a build never admits
 * (and charges) work from an upstream whose bytes no longer exist.
 */
export async function reconcileLostReferenceViewFiles(characterId: string): Promise<number> {
  const assets = await db()
    .select({ imageId: images.id, ownerId: images.ownerId })
    .from(characterReferenceViews)
    .innerJoin(images, eq(images.id, characterReferenceViews.imageId))
    .where(and(
      eq(characterReferenceViews.characterId, characterId),
      eq(characterReferenceViews.current, true),
      eq(images.status, "ready"),
    ));
  let settled = 0;
  for (const asset of assets) {
    if (await failLostReferenceViewAsset(asset.imageId, asset.ownerId)) settled += 1;
  }
  return settled;
}

/** Sweep every character that still has a pending attempt; live leases are preserved. */
export async function reconcileOrphanedReferenceViewAttempts(now: Date = new Date()): Promise<number> {
  const pending = await db()
    .selectDistinct({ characterId: characterReferenceViews.characterId })
    .from(characterReferenceViews)
    .where(and(
      eq(characterReferenceViews.current, true),
      eq(characterReferenceViews.status, "pending"),
    ));
  let reconciled = 0;
  for (const row of pending) {
    reconciled += await reconcileExpiredReferenceViewWork(row.characterId, now);
  }
  return reconciled;
}
