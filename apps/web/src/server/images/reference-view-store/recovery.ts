import { linkImportedProviderTask } from "../image-provider-tasks";
import { and, eq, sql } from "drizzle-orm";
import { newId } from "@/lib/ids";
import {
  REFERENCE_VIEW_GENERATION_VERSION,
  referenceViewBodySetMoved,
  sameReferenceView,
  type ReferenceView,
  type ReferenceViewSummary,
} from "@/contracts";
import { characterReferenceViews, claimOwnerJobSlot, db, images, jobs } from "../../db";
import {
  mergeMetaSql,
  READY_RETIRED_META_KEYS,
  type ImageRow,
  type WrittenImageInfo,
} from "../asset-storage";
import { paidOutputOffer, type PaidOutput } from "../paid-output";
import { type ReferenceViewExecutor, withReferenceViewLock } from "./lock";
import {
  slotKey,
  payloadLeases,
  lockLiveReferenceViewLeaseJob,
  referenceViewReplacementBusy,
} from "./leases";
import {
  type ReferenceViewRow,
  planIncludes,
  approvedUpstreamLineageId,
  readAcceptedPortrait,
  readReferenceViewCharacter,
  readAcceptedPortraitSource,
  currentReferenceViewRow,
  getReferenceViewSet,
  slotSummaryInTransaction,
} from "./sheet";
import type { ReferenceViewWriteRefusal } from "./review";

// Offer and install already-paid output while the slot’s recovery claim is live.

/**
 * What a recovery answers (`recoverReferenceView`). `unavailable` is transient —
 * the offer stands and the owner may try again; `expired` means the paid
 * output is gone for good and the offer is withdrawn. `job_cap` means the owner
 * already has as many jobs in flight as their cap admits (`active` of `limit`):
 * nothing was claimed or written, and the offer stands for a later try.
 */
export type RecoverReferenceViewResult =
  | { status: "recovered"; view: ReferenceViewSummary }
  | { status: ReferenceViewWriteRefusal }
  | { status: "job_cap"; active: number; limit: number };

/** A recovery the pre-read admits: the failed attempt, its failed render's row, and the output to fetch. */
export type ReferenceViewRecoveryRead =
  | { readonly ok: true; readonly attempt: ReferenceViewRow; readonly asset: ImageRow; readonly output: PaidOutput }
  | { readonly ok: false; readonly refusal: ReferenceViewWriteRefusal };

/**
 * Every check a recovery makes before it spends a download, outside any lock —
 * restoration's pre-read, for a failed attempt. In order: the owned character
 * has an accepted portrait, the slot is in its plan, the slot's current row is
 * this attempt and still `failed`, nothing is building on the slot or below
 * it, the failed render's row still offers its paid output and the attempt
 * still projects `recoverable`, and the accepted portrait's bytes are still the
 * ones the attempt was rendered from.
 *
 * An offer that exists but no longer fits the sheet is `incompatible`; an offer
 * the provider has shown is gone is `expired`, and so is a link retention has
 * already nulled — the commit's answer for the same condition, and only a stale
 * tab can ask, since recovery is offered only on a linked row. A link this
 * owner-, kind- and entity-scoped read cannot resolve, or a failure with no
 * paid output, is `unavailable`. The commit re-checks all of it under the
 * character lock.
 */
export async function readReferenceViewRecovery(input: {
  characterId: string;
  ownerId: string;
  view: ReferenceView;
  attemptId: string;
}): Promise<ReferenceViewRecoveryRead> {
  const { characterId, ownerId, view } = input;
  const refuse = (refusal: ReferenceViewWriteRefusal): ReferenceViewRecoveryRead => ({ ok: false, refusal });
  const accepted = await readAcceptedPortrait(characterId, ownerId);
  if (accepted === undefined || accepted === null) return refuse("not_found");
  const character = await readReferenceViewCharacter(characterId, ownerId, db());
  if (character === undefined) return refuse("not_found");
  if (!planIncludes(character.plan, view)) return refuse("ineligible");
  // The sheet as an ordinary read projects it: expired leases and lost files
  // are reconciled first, so the offer is judged against what the studio shows.
  const set = await getReferenceViewSet(characterId, ownerId);
  const summary = set.views.find((entry) => sameReferenceView(entry, view));
  const attempt = await currentReferenceViewRow(characterId, view);
  if (summary === undefined || attempt === undefined || attempt.id !== input.attemptId ||
      summary.attemptId !== attempt.id || attempt.status !== "failed") {
    return refuse("changed");
  }
  if (await referenceViewReplacementBusy(characterId, ownerId, view)) return refuse("busy");
  // Retention deleted the failed render's row and the foreign key nulled the
  // link: the window has closed, exactly as the commit finds it.
  if (attempt.imageId === null) return refuse("expired");
  const [asset] = await db().select().from(images).where(and(
    eq(images.id, attempt.imageId), eq(images.ownerId, ownerId), eq(images.kind, "reference_view"),
    eq(images.entityKind, "character"), eq(images.entityId, characterId),
  )).limit(1);
  if (asset === undefined) return refuse("unavailable");
  const offer = paidOutputOffer(asset);
  if (offer.state === "withdrawn") return refuse("expired");
  if (offer.state === "none") return refuse("unavailable");
  if (!summary.recoverable) return refuse("incompatible");
  const source = await readAcceptedPortraitSource(characterId, ownerId);
  if (!source.ok) return refuse(source.reason === "not_found" ? "not_found" : "incompatible");
  if (source.imageId !== attempt.sourceImageId || source.contentHash !== attempt.sourceContentHash) return refuse("incompatible");
  return { ok: true, attempt, asset, output: offer.output };
}

/**
 * A recovery's claim on its slot, or why it could not take one.
 *
 * A recovery downloads for as long as the provider is slow — minutes, at the
 * worst moment — and the browser tab that asked is no guard on what another
 * tab, a reload or another process does meanwhile. So for its whole run a
 * recovery holds the slot exactly as a build does: a heartbeat-live
 * `reference_views` job whose payload leases the slot, with the lease's
 * attempt set to the failed attempt being recovered. Every lease reader sees
 * it — `claimReferenceViewLeases` (single and batch regenerate),
 * `referenceViewSlotBusy`, `referenceViewReplacementBusy` (upload,
 * restoration, another recovery) and the sheet's `building` — and answers
 * `busy`. It lives as long as its process beats it (`JOB_HEARTBEAT_INTERVAL_MS`)
 * whatever happens to the client, and it lapses within `JOB_STALE_MS` of the
 * process dying, which leaves the failed attempt and its offer exactly as they
 * were. The leased row is `failed`, never `pending`, so lease reconciliation
 * and the build's own finalize and fail fencing never act on it.
 *
 * The claim is work in flight like any job's — a download and a decode that
 * can hold a worker for minutes — so it takes one of the owner's job slots
 * (`claimOwnerJobSlot`, `server/db/job-slots.ts`) and is refused `job_cap`
 * when none is free. It charges no budget.
 */
export type ReferenceViewRecoveryClaim =
  | { readonly ok: true; readonly jobId: string }
  | { readonly ok: false; readonly refusal: "changed" | "busy" }
  | { readonly ok: false; readonly refusal: "job_cap"; readonly active: number; readonly limit: number };

/**
 * Take the slot for one recovery, under the character lock: the slot's current
 * row must still be this failed attempt (`changed` otherwise), and nothing may
 * be building on the slot or below it (`busy`) — the pre-read's checks, made
 * again where they cannot race. Then, in the same transaction, the claim row
 * is admitted against the owner's job cap exactly as every other job is: one
 * count under the owner's job-slot lock, with ordinary jobs and other
 * characters' recoveries alike, and a refusal (`job_cap`) that inserts nothing.
 * Every refusal here writes nothing, so the failed attempt and its offer stand.
 *
 * Lock order: the `characters` row (`withReferenceViewLock`), then the owner's
 * job-slot advisory lock, then nothing — the order `claimOwnerJobSlot` requires.
 * The lock's only other taker, `claimJobSlot`, holds no character lock in its
 * transaction, and the build's lease claim takes the character lock only after
 * its job slot's transaction has committed.
 */
export async function claimReferenceViewRecovery(input: {
  characterId: string;
  ownerId: string;
  view: ReferenceView;
  attemptId: string;
}): Promise<ReferenceViewRecoveryClaim> {
  const { characterId, ownerId, view } = input;
  return withReferenceViewLock<ReferenceViewRecoveryClaim>(characterId, async (tx) => {
    const current = await currentReferenceViewRow(characterId, view, tx);
    if (current === undefined || current.id !== input.attemptId || current.status !== "failed") {
      return { ok: false, refusal: "changed" };
    }
    if (await referenceViewReplacementBusy(characterId, ownerId, view, tx)) return { ok: false, refusal: "busy" };
    const slot = await claimOwnerJobSlot(tx, {
      id: newId(),
      ownerId,
      type: "reference_views",
      chatId: null,
      payload: {
        characterId,
        targets: [slotKey(view)],
        leases: [{ angle: view.angle, wardrobe: view.wardrobe, attemptId: input.attemptId }],
        // The character media-jobs read lists this attempt, with its image
        // once the recovery has installed one.
        referenceViewAttemptIds: [input.attemptId],
        recovery: true,
      },
    });
    if (!slot.ok) return { ok: false, refusal: "job_cap", active: slot.active, limit: slot.limit };
    return { ok: true, jobId: slot.jobId };
  });
}

/** One heartbeat on a recovery's claim, while and only while it is still running. Never throws. */
export async function beatReferenceViewRecoveryClaim(jobId: string, at: Date = new Date()): Promise<boolean> {
  try {
    const beat = await db()
      .update(jobs)
      .set({ heartbeatAt: at })
      .where(and(eq(jobs.id, jobId), eq(jobs.type, "reference_views"), eq(jobs.status, "running")))
      .returning({ id: jobs.id });
    return beat.length > 0;
  } catch {
    // Heartbeats are best-effort: a claim the database stops taking lapses
    // within JOB_STALE_MS, as it would had the process died.
    return false;
  }
}

/**
 * How a recovery's claim settles. A recovery that ended in a refusal settles
 * `done` with nothing built and the refusal's diagnostic code, the way a build
 * that rendered nothing settles; one that threw settles `failed` with its text.
 */
export type ReferenceViewRecoveryClaimSettlement =
  | { readonly recovered: true }
  | { readonly recovered: false; readonly code: string | null; readonly error: string | null };

/** Settle a claim on the caller's connection: its lease goes, and the job reads as finished. */
async function settleRecoveryClaim(
  executor: ReferenceViewExecutor,
  jobId: string,
  settlement: ReferenceViewRecoveryClaimSettlement,
): Promise<void> {
  const outcome = settlement.recovered
    ? { leases: [], planned: 1, built: 1, failed: 0 }
    : { leases: [], planned: 1, built: 0, failed: 1, ...(settlement.code === null ? {} : { code: settlement.code }) };
  const error = settlement.recovered ? null : settlement.error;
  await executor
    .update(jobs)
    .set({
      status: error === null ? "done" : "failed",
      finishedAt: new Date(),
      payload: sql`${jobs.payload} || ${JSON.stringify(outcome)}::jsonb`,
      ...(error === null ? {} : { error: error.slice(0, 500) }),
    })
    .where(and(eq(jobs.id, jobId), eq(jobs.type, "reference_views"), eq(jobs.status, "running")));
}

/**
 * Release a recovery's claim after any end but an installed one — the install
 * releases its own claim in the transaction that installs. Guarded on a claim
 * still running, so releasing twice changes nothing.
 */
export async function releaseReferenceViewRecoveryClaim(
  jobId: string,
  settlement: ReferenceViewRecoveryClaimSettlement,
): Promise<void> {
  await settleRecoveryClaim(db(), jobId, settlement);
}

export interface InstallRecoveredReferenceViewInput {
  characterId: string;
  ownerId: string;
  view: ReferenceView;
  attemptId: string;
  /** The recovery's own claim on the slot (`claimReferenceViewRecovery`), which must still be live. */
  claimJobId: string;
  /** The failed render's row the output was fetched for — the offer the attempt must still link. */
  failedImageId: string;
  /** The pending copy holding the recovered bytes. */
  copyId: string;
  /** What writing those bytes recorded — `saveImageBuffer`'s file facts. */
  written: WrittenImageInfo;
}

/**
 * Install a recovered output as the SAME attempt, under the character lock:
 * the failed row goes `ready`, unreviewed, rendered, its failure cleared and
 * its recorded upstream and body-image set untouched, pointing at the copy —
 * which goes `ready` in the same transaction. Restoration's commit, for a
 * failed attempt.
 *
 * Every pre-read check is made again here: the owner, the accepted portrait's
 * id and bytes, the plan, the current attempt still this one and still failed,
 * the recovery's own claim still live, nothing else building on the slot or
 * below it, the generation version, the upstream slot's approved lineage, the
 * body-image set, and the failed render's row still linked. A link that is
 * gone means retention deleted that row and the foreign key nulled it: the
 * window closed while the bytes were in flight, so the answer is `expired`. A
 * claim that lapsed means other writers may already have been admitted to the
 * slot, so nothing is installed and the offer stands (`unavailable`).
 *
 * The claim is released in the same transaction that installs, so the slot
 * never reads free with the failed attempt still current. A refusal leaves the
 * claim to the caller, which releases it after every other end.
 *
 * The review revision moves on, because the attempt now shows an image a
 * viewer of the failed tile never saw; a verdict sent against the failure is
 * refused as `changed`. Nothing here deletes anything — the caller compensates
 * a copy this refuses.
 */
export async function installRecoveredReferenceView(input: InstallRecoveredReferenceViewInput): Promise<RecoverReferenceViewResult> {
  const { characterId, ownerId, view } = input;
  return withReferenceViewLock<RecoverReferenceViewResult>(characterId, async (tx) => {
    const source = await readAcceptedPortraitSource(characterId, ownerId, tx);
    if (!source.ok) return { status: source.reason === "not_found" ? "not_found" : "incompatible" };
    const character = await readReferenceViewCharacter(characterId, ownerId, tx);
    if (character === undefined) return { status: "not_found" };
    if (!planIncludes(character.plan, view)) return { status: "ineligible" };
    const current = await currentReferenceViewRow(characterId, view, tx);
    if (current === undefined || current.id !== input.attemptId || current.status !== "failed") return { status: "changed" };
    const now = new Date();
    const claim = await lockLiveReferenceViewLeaseJob(tx, { characterId, ownerId, jobId: input.claimJobId }, now);
    const claimed = claim !== null && payloadLeases(claim.payload).some((lease) =>
      slotKey(lease) === slotKey(view) && lease.attemptId === input.attemptId);
    if (!claimed) return { status: "unavailable" };
    if (await referenceViewReplacementBusy(characterId, ownerId, view, tx, now, input.claimJobId)) return { status: "busy" };
    if (current.sourceImageId !== source.imageId || current.sourceContentHash !== source.contentHash ||
        current.generationVersion !== REFERENCE_VIEW_GENERATION_VERSION ||
        referenceViewBodySetMoved({
          method: "rendered", bodyReferenceSet: current.bodyReferenceSet, currentBodyReferenceSet: character.bodySetFor(view),
        })) {
      return { status: "incompatible" };
    }
    if (current.upstreamViewId !== null &&
        approvedUpstreamLineageId(await getReferenceViewSet(characterId, ownerId, undefined, tx), view) !== current.upstreamViewId) {
      return { status: "incompatible" };
    }
    if (current.imageId === null) return { status: "expired" };
    if (current.imageId !== input.failedImageId) return { status: "changed" };

    const [updated] = await tx
      .update(characterReferenceViews)
      .set({
        status: "ready",
        imageId: input.copyId,
        method: "rendered",
        failureCode: null,
        failureMessage: null,
        verdict: null,
        reviewedByUserId: null,
        reviewedAt: null,
        reviewRevision: current.reviewRevision + 1,
      })
      .where(and(
        eq(characterReferenceViews.id, current.id),
        eq(characterReferenceViews.current, true),
        eq(characterReferenceViews.status, "failed"),
      ))
      .returning({ id: characterReferenceViews.id });
    if (!updated) return { status: "changed" };
    // The copy becomes `ready` exactly as `saveImageBuffer` makes a render
    // ready: its byte count, the file facts the write recorded, and none of the
    // failure or lease keys a ready row never carries.
    await tx
      .update(images)
      .set({
        status: "ready",
        bytes: input.written.bytes,
        meta: mergeMetaSql(
          { width: input.written.width, height: input.written.height, bytes: input.written.bytes },
          READY_RETIRED_META_KEYS,
        ),
      })
      .where(and(eq(images.id, input.copyId), eq(images.ownerId, ownerId), eq(images.kind, "reference_view")));
    await linkImportedProviderTask(tx, input.failedImageId, ownerId, input.copyId);
    await settleRecoveryClaim(tx, input.claimJobId, { recovered: true });
    return { status: "recovered", view: await slotSummaryInTransaction(tx, characterId, ownerId, view) };
  });
}
