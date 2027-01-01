import { linkImportedProviderTask } from "../image-provider-tasks";
import { and, eq, gt, sql } from "drizzle-orm";
import { parseOrNull } from "@/lib/parse";
import { diag, type DiagnosticSink } from "@/contracts/diagnostics";
import {
  REFERENCE_VIEW_GENERATION_VERSION,
  referenceViewAngleIdSchema,
  referenceViewLineBusy,
  referenceViewUpstream,
  referenceViewSecondaryBodyView,
  referenceViewWardrobeSchema,
  sameReferenceView,
  type ReferenceView,
  type ReferenceViewMethod,
  type ReferenceViewSummary,
} from "@/contracts";
import { characterReferenceViews, characters, jobs, JOB_STALE_MS } from "../../db";
import { withReferenceViewLock } from "./lock";
import {
  type ReferenceViewLease,
  type ReferenceViewLeaseClaim,
  slotKey,
  objectPayload,
  payloadLeases,
  payloadReferenceViewAttemptIds,
  liveReferenceViewLeaseJobs,
  lockLiveReferenceViewLeaseJob,
  leasedSlots,
  pendingReferenceViewSlots,
  referenceViewReplacementBusy,
  liveLeaseForAttempt,
  releaseReferenceViewLease,
} from "./leases";
import { reconcileReferenceViewLeasesInTransaction } from "./reconciliation";
import {
  planIncludes,
  approvedUpstreamLineageId,
  readAcceptedPortrait,
  readReferenceViewPlan,
  readReferenceViewCharacter,
  readAcceptedPortraitSource,
  currentReferenceViewRow,
  getReferenceViewSet,
  slotSummaryInTransaction,
} from "./sheet";

// Claim, reserve, settle, and upload slot attempts under the character lock.

/**
 * A queued view did not start because the view it is built from is no longer
 * approved — regenerated, undone or gone stale since the approval that queued
 * it. Nothing was reserved or rendered; that view's next approval queues it.
 * Pushed by the build lane when its read finds no approved upstream, and by the
 * reservation when the upstream moved after that read.
 */
export const REFERENCE_VIEW_UPSTREAM_UNAPPROVED = "images.reference_views.upstream_unapproved";

/** Claim every currently available requested slot for one already-inserted job. */
export function claimReferenceViewLeases(input: {
  characterId: string;
  ownerId: string;
  jobId: string;
  targets: readonly ReferenceView[];
  now?: Date;
}): Promise<ReferenceViewLeaseClaim> {
  return withReferenceViewLock(input.characterId, async (tx) => {
    const now = input.now ?? new Date();
    await reconcileReferenceViewLeasesInTransaction(tx, input.characterId, now);
    const [job] = await tx
      .select({ id: jobs.id, ownerId: jobs.ownerId, payload: jobs.payload, heartbeatAt: jobs.heartbeatAt })
      .from(jobs)
      .where(and(
        eq(jobs.id, input.jobId),
        eq(jobs.ownerId, input.ownerId),
        eq(jobs.type, "reference_views"),
        eq(jobs.status, "running"),
        gt(jobs.heartbeatAt, new Date(now.getTime() - JOB_STALE_MS)),
        sql`${jobs.payload} ->> 'characterId' = ${input.characterId}`,
      ))
      .limit(1)
      .for("update");
    if (!job) return { claimed: [], busy: [...input.targets] };

    const others = leasedSlots(await liveReferenceViewLeaseJobs(tx, input.characterId, now, input.ownerId, input.jobId));
    const occupied = new Set(others.map(slotKey));
    // Every slot building now, as the lock serializes it: other live leases,
    // and pending attempts (reconciliation above has already failed every
    // pending attempt no live lease owns, but for one whose render still
    // holds its own live render lease — still running, so still building).
    const building = [...others, ...(await pendingReferenceViewSlots(tx, input.characterId))];
    const claimed: ReferenceViewLease[] = [];
    const busy: ReferenceView[] = [];
    for (const target of input.targets) {
      // The build order, under the same lock as the claim: a slot whose
      // upstream (at any depth) or whose dependent (at any depth) is building
      // — or was just claimed by this same request — is `busy`, never leased,
      // so it is never charged. Two requests that each passed the route's
      // pre-admission checks cannot both lease one line of the sheet.
      if (occupied.has(slotKey(target)) || referenceViewLineBusy(target, [...building, ...claimed])) busy.push(target);
      else claimed.push({ ...target, attemptId: null });
    }
    const payload = objectPayload(job.payload);
    const [updated] = await tx
      .update(jobs)
      .set({
        payload: {
          ...payload,
          targets: claimed.map(slotKey),
          leases: claimed,
        },
      })
      .where(and(
        eq(jobs.id, job.id),
        eq(jobs.status, "running"),
        gt(jobs.heartbeatAt, new Date(now.getTime() - JOB_STALE_MS)),
      ))
      .returning({ id: jobs.id });
    if (!updated) return { claimed: [], busy: [...input.targets] };
    return { claimed, busy };
  });
}

export interface ReserveReferenceViewInput {
  /** The heartbeat-live job that owns this slot's lease. */
  jobId: string;
  characterId: string;
  ownerId: string;
  view: ReferenceView;
  /** The accepted portrait this attempt renders from. */
  sourceImageId: string;
  sourceContentHash: string;
  /**
   * The upstream attempt whose bytes this render will send
   * (`referenceViewUpstream`). Required to be that slot's approved current
   * attempt for any view that has an upstream; ignored for a root view.
   */
  upstreamViewId?: string | null;
  /**
   * The key of the body images the worker read and routed to this view
   * (`referenceViewBodySetKey`); absent is the empty set. Required to be the
   * same key over the character's images at reservation, under the lock, and
   * recorded on the row.
   */
  bodyReferenceSet?: string | null;
  /** Where a refusal the worker should hear about is said — the upstream moving under it. */
  sink?: DiagnosticSink;
}

/**
 * Claim the slot for a new attempt: retire whatever was current and insert a
 * `pending` row in its place, in ONE transaction.
 *
 * One statement, not two, because the partial unique index means a retire that
 * commits without its insert leaves a slot with no current row and an insert
 * without its retire fails outright. Retiring to `superseded` rather than
 * deleting is the lifecycle's whole shape: the previous attempt stays readable
 * as history, and its asset is collected by the sweep a week later rather than
 * the instant the owner asked for a retry.
 */
export async function reserveReferenceView(input: ReserveReferenceViewInput): Promise<string | null> {
  return (await reserveReferenceViewForBuild(input))?.viewId ?? null;
}

export async function reserveReferenceViewForBuild(
  input: ReserveReferenceViewInput & { secondaryBodyView?: { attemptId: string; imageId: string } },
): Promise<{ viewId: string; secondaryBodyViewApproved: boolean } | null> {
  const { characterId, view } = input;
  return withReferenceViewLock(characterId, async (tx) => {
    const now = new Date();
    const job = await lockLiveReferenceViewLeaseJob(tx, input, now);
    const lease = job && payloadLeases(job.payload).find((candidate) => slotKey(candidate) === slotKey(view));
    if (!job || !lease || lease.attemptId !== null) return null;
    // The build reads and hashes its portrait before workers reserve slots. If
    // the owner accepts another portrait while those workers are waiting for
    // this lock, refuse the stale reservation before any provider call.
    const acceptedImageId = await readAcceptedPortrait(characterId, input.ownerId, tx);
    if (acceptedImageId !== input.sourceImageId) return null;
    const character = await readReferenceViewCharacter(characterId, input.ownerId, tx);
    if (character === undefined || !planIncludes(character.plan, view)) return null;
    // The body images, under the same lock: a render whose worker read a set
    // the owner has since changed would arrive stale, so it spends nothing and
    // the slot keeps what it shows; the next build reads the new set.
    const bodyReferenceSet = input.bodyReferenceSet ?? null;
    if (bodyReferenceSet !== character.bodySetFor(view)) return null;
    // The build order, under the same lock: a dependent renders only from its
    // upstream's approved current attempt, and only from the one the worker has
    // already read. An upstream regenerated, undone or gone stale since the
    // approval that queued this slot refuses here, before any provider call,
    // and the slot waits for that view's next approval to queue it again.
    const upstream = referenceViewUpstream(view);
    const secondary = input.secondaryBodyView && referenceViewSecondaryBodyView(view);
    const set = upstream !== null || secondary
      ? await getReferenceViewSet(characterId, input.ownerId, undefined, tx)
      : null;
    let upstreamViewId: string | null = null;
    if (upstream !== null) {
      const approved = set && approvedUpstreamLineageId(set, view);
      if (approved === null || approved !== (input.upstreamViewId ?? null)) {
        input.sink?.push(
          diag("warn", REFERENCE_VIEW_UPSTREAM_UNAPPROVED, "the view this one is built from changed before it rendered, so nothing was reserved", {
            context: {
              characterId,
              angle: view.angle,
              wardrobe: view.wardrobe,
              upstreamAngle: upstream.angle,
              upstreamWardrobe: upstream.wardrobe,
              read: input.upstreamViewId ?? null,
              approved,
            },
          }),
        );
        return null;
      }
      upstreamViewId = approved;
    }
    // Optional evidence can disappear without interrupting the normal build.
    // Match the exact current attempt AND image to the bytes the worker read.
    const secondaryBodyViewApproved = Boolean(secondary && set?.views.some((slot) =>
      sameReferenceView(slot, secondary.view) && slot.consumable &&
      slot.attemptId === input.secondaryBodyView?.attemptId && slot.imageId === input.secondaryBodyView?.imageId,
    ));
    await tx
      .update(characterReferenceViews)
      // `updated_at` is bumped by the column's own `$onUpdate`, and it is what the
      // retention window is measured from: the clock on a retired view's bytes
      // starts when it was retired, not when it was made.
      .set({ current: false, status: "superseded" })
      .where(
        and(
          eq(characterReferenceViews.characterId, characterId),
          eq(characterReferenceViews.angleId, view.angle),
          eq(characterReferenceViews.wardrobe, view.wardrobe),
          eq(characterReferenceViews.current, true),
        ),
      );
    const [row] = await tx
      .insert(characterReferenceViews)
      .values({
        characterId,
        angleId: view.angle,
        wardrobe: view.wardrobe,
        current: true,
        status: "pending",
        sourceImageId: input.sourceImageId,
        sourceContentHash: input.sourceContentHash,
        generationVersion: REFERENCE_VIEW_GENERATION_VERSION,
        upstreamViewId,
        bodyReferenceSet,
      })
      .returning({ id: characterReferenceViews.id });
    if (!row) throw new Error("character_reference_views insert returned no row");
    const leases = payloadLeases(job.payload).map((candidate) =>
      slotKey(candidate) === slotKey(view) ? { ...candidate, attemptId: row.id } : candidate,
    );
    const payload = objectPayload(job.payload);
    const [updated] = await tx
      .update(jobs)
      .set({
        payload: {
          ...payload,
          leases,
          referenceViewAttemptIds: [...new Set([...payloadReferenceViewAttemptIds(payload), row.id])].slice(0, 64),
        },
      })
      .where(and(
        eq(jobs.id, job.id),
        eq(jobs.status, "running"),
        gt(jobs.heartbeatAt, new Date(now.getTime() - JOB_STALE_MS)),
      ))
      .returning({ id: jobs.id });
    if (!updated) throw new Error("reference view lease disappeared during reservation");
    return { viewId: row.id, secondaryBodyViewApproved };
  });
}

export interface FinalizeReferenceViewInput {
  jobId: string;
  viewId: string;
  characterId: string;
  ownerId: string;
  imageId: string;
  method: ReferenceViewMethod;
  /** Owner id to stamp as the reviewer, for a view that arrives already reviewed (an upload). */
  reviewedByUserId?: string;
  /**
   * The upstream attempt the render actually SENT, or null when the model had
   * no room for it — the reservation recorded the one it was given, and a view
   * the upstream never reached does not depend on it. Absent keeps the
   * reservation's record.
   */
  upstreamViewId?: string | null;
}

export interface InstallUploadedReferenceViewInput extends Omit<ReserveReferenceViewInput, "jobId"> {
  imageId: string;
  expectedCurrentAttemptId: string | null;
  expectedCurrentRevision: number;
}

export type InstallUploadedReferenceViewResult =
  | { status: "uploaded"; view: ReferenceViewSummary }
  | { status: "busy" }
  | { status: "changed" }
  | { status: "not_found" }
  | { status: "not_accepted" }
  | { status: "ineligible" };

/** Install a processed upload only while the slot and accepted source still match its initial read. */
export async function installUploadedReferenceView(input: InstallUploadedReferenceViewInput): Promise<InstallUploadedReferenceViewResult> {
  return withReferenceViewLock<InstallUploadedReferenceViewResult>(input.characterId, async (tx) => {
    const plan = await readReferenceViewPlan(input.characterId, input.ownerId, tx);
    if (plan === undefined) return { status: "not_found" };
    if (!planIncludes(plan, input.view)) return { status: "ineligible" };
    const source = await readAcceptedPortraitSource(input.characterId, input.ownerId, tx);
    if (!source.ok) return { status: source.reason === "not_found" ? "not_found" : "not_accepted" };
    if (await referenceViewReplacementBusy(input.characterId, input.ownerId, input.view, tx)) return { status: "busy" };
    const current = await currentReferenceViewRow(input.characterId, input.view, tx);
    if (source.imageId !== input.sourceImageId || source.contentHash !== input.sourceContentHash ||
        (current?.id ?? null) !== input.expectedCurrentAttemptId || (current?.reviewRevision ?? 0) !== input.expectedCurrentRevision) {
      return { status: "changed" };
    }
    if (current) await tx.update(characterReferenceViews).set({ current: false, status: "superseded" }).where(eq(characterReferenceViews.id, current.id));
    // An upload is the owner's own answer, rendered from nothing upstream and
    // from no body image, so it records neither and goes stale by neither.
    const [candidate] = await tx.insert(characterReferenceViews).values({
      characterId: input.characterId, angleId: input.view.angle, wardrobe: input.view.wardrobe,
      current: true, status: "ready", sourceImageId: source.imageId, sourceContentHash: source.contentHash,
      generationVersion: REFERENCE_VIEW_GENERATION_VERSION, imageId: input.imageId, method: "uploaded",
      verdict: "approved", reviewedByUserId: input.ownerId, reviewedAt: new Date(), upstreamViewId: null,
      bodyReferenceSet: null,
    }).returning({ id: characterReferenceViews.id });
    if (!candidate) throw new Error("reference upload returned no candidate");
    return { status: "uploaded", view: await slotSummaryInTransaction(tx, input.characterId, input.ownerId, input.view) };
  });
}

/** `fenced` means this worker no longer owns the current slot and wrote nothing. */
export type FinalizeReferenceViewResult = "ready" | "stale" | "fenced";

/**
 * Settle a reserved row with the bytes it produced.
 *
 * A compare-and-set on the character's accepted pointer, INSIDE the transaction:
 * a render takes tens of seconds, and the owner can accept a different portrait
 * in the middle of one. If the pointer still names the portrait this attempt
 * rendered from, the row is `ready`; if it moved, the row is `stale` and stays
 * current, because the owner is better served by a tile that says "this was made
 * from the portrait you replaced" than by a slot that silently reads `missing`.
 * (Read-time projection would call it stale regardless — writing it is what
 * lets the row say so without a join.)
 *
 * An upload arrives already reviewed: an owner who supplies a view has, by
 * supplying it, performed the review the render path asks them for.
 */
export async function finalizeReferenceView(input: FinalizeReferenceViewInput): Promise<FinalizeReferenceViewResult> {
  return withReferenceViewLock(input.characterId, async (tx) => {
    const [row] = await tx
      .select({
        sourceImageId: characterReferenceViews.sourceImageId,
        angleId: characterReferenceViews.angleId,
        wardrobe: characterReferenceViews.wardrobe,
        current: characterReferenceViews.current,
        status: characterReferenceViews.status,
      })
      .from(characterReferenceViews)
      .where(eq(characterReferenceViews.id, input.viewId))
      .limit(1);
    const ownedLease = await liveLeaseForAttempt(tx, input);
    if (
      row === undefined ||
      !row.current ||
      row.status !== "pending" ||
      ownedLease === null ||
      ownedLease.lease.angle !== row.angleId ||
      ownedLease.lease.wardrobe !== row.wardrobe
    ) return "fenced";
    const [character] = await tx
      .select({ acceptedAvatarImageId: characters.acceptedAvatarImageId })
      .from(characters)
      .where(and(eq(characters.id, input.characterId), eq(characters.ownerId, input.ownerId)))
      .limit(1);
    const angle = row === undefined ? null : parseOrNull(referenceViewAngleIdSchema, row.angleId);
    const wardrobe = row === undefined ? null : parseOrNull(referenceViewWardrobeSchema, row.wardrobe);
    const plan = await readReferenceViewPlan(input.characterId, input.ownerId, tx);
    const eligible = angle !== null && wardrobe !== null && plan !== undefined && planIncludes(plan, { angle, wardrobe });
    const stale =
      row === undefined ||
      row.sourceImageId === null ||
      character === undefined ||
      character.acceptedAvatarImageId !== row.sourceImageId ||
      !eligible;
    const reviewed = input.reviewedByUserId;
    const [updated] = await tx
      .update(characterReferenceViews)
      .set({
        status: stale ? "stale" : "ready",
        imageId: input.imageId,
        method: input.method,
        ...(input.upstreamViewId === undefined ? {} : { upstreamViewId: input.upstreamViewId }),
        // An upload arrives reviewed, so it arrives with a verdict: supplying a
        // view IS the approval, and the row has to say so in the one column
        // that outlives its own supersession.
        ...(reviewed === undefined
          ? {}
          : { verdict: "approved" as const, reviewedByUserId: reviewed, reviewedAt: new Date() }),
      })
      .where(and(
        eq(characterReferenceViews.id, input.viewId),
        eq(characterReferenceViews.current, true),
        eq(characterReferenceViews.status, "pending"),
      ))
      .returning({ id: characterReferenceViews.id });
    if (!updated) return "fenced";
    if (input.method === "rendered") await linkImportedProviderTask(tx, input.imageId, input.ownerId, input.imageId);
    await releaseReferenceViewLease(tx, ownedLease.job, input.viewId);
    return stale ? "stale" : "ready";
  });
}

/**
 * Mark a reserved row failed with the reason.
 *
 * A failed view is an ordinary outcome, not an incident: the expected instance
 * is a `bare` view a provider's moderation refused, and the row records the
 * refusal so the studio can offer an upload instead. The row stays current —
 * there is nothing better to be current — and a regenerate makes a new one.
 *
 * The row keeps its failed render's own images row as its `image_id`, with the
 * upstream lineage that render actually sent — exactly what
 * `finalizeReferenceView` would have recorded — because a render can succeed
 * and be billed and still fail its download, and that failed row is what
 * offers the paid output for recovery (`recoverable`). The sheet never draws or
 * consumes a failed row; the offer ends when retention deletes that images row
 * and the foreign key nulls the link.
 */
export async function failReferenceView(input: {
  jobId: string;
  viewId: string;
  characterId: string;
  ownerId: string;
  failureCode: string;
  failureMessage: string;
  /** The failed render's own images row (`runImagePipeline`'s `imageId`). */
  imageId: string;
  /** The upstream lineage the render actually SENT, or null when it sent none. */
  upstreamViewId: string | null;
}): Promise<"failed" | "fenced"> {
  return withReferenceViewLock(input.characterId, async (tx) => {
    const ownedLease = await liveLeaseForAttempt(tx, input);
    if (ownedLease === null) return "fenced";
    const [updated] = await tx
      .update(characterReferenceViews)
      .set({
        status: "failed",
        imageId: input.imageId,
        upstreamViewId: input.upstreamViewId,
        failureCode: input.failureCode,
        failureMessage: input.failureMessage.slice(0, 500),
      })
      .where(and(
        eq(characterReferenceViews.id, input.viewId),
        eq(characterReferenceViews.current, true),
        eq(characterReferenceViews.status, "pending"),
      ))
      .returning({ id: characterReferenceViews.id });
    if (!updated) return "fenced";
    await releaseReferenceViewLease(tx, ownedLease.job, input.viewId);
    return "failed";
  });
}
