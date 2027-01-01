import { and, eq, gt, inArray, ne, sql } from "drizzle-orm";
import { parseOrNull } from "@/lib/parse";
import {
  referenceViewAngleIdSchema,
  referenceViewDescendantBusy,
  referenceViewWardrobeSchema,
  type ReferenceView,
} from "@/contracts";
import { characterReferenceViews, db, jobs, JOB_STALE_MS } from "../../db";
import type { ReferenceViewExecutor, ReferenceViewTransaction } from "./lock";

// Interpret and fence heartbeat-live slot leases on the caller’s connection.

/** A job payload lease. The attempt id is filled atomically when its worker reserves the row. */
export interface ReferenceViewLease extends ReferenceView {
  readonly attemptId: string | null;
}

export interface ReferenceViewLeaseClaim {
  readonly claimed: readonly ReferenceViewLease[];
  readonly busy: readonly ReferenceView[];
}

type ReferenceViewLeaseJob = Pick<typeof jobs.$inferSelect, "id" | "ownerId" | "payload" | "heartbeatAt">;

/**
 * The slot key as one comparable string — the map key the projection groups
 * on. A visible separator: registry ids carry no colon, and a key nobody can
 * read in a debugger or a log is a key nobody can debug.
 */
export function slotKey(view: ReferenceView): string {
  return `${view.angle}:${view.wardrobe}`;
}

export function objectPayload(payload: unknown): Record<string, unknown> {
  return typeof payload === "object" && payload !== null && !Array.isArray(payload)
    ? { ...(payload as Record<string, unknown>) }
    : {};
}

export function payloadLeases(payload: unknown): ReferenceViewLease[] {
  const candidate = objectPayload(payload).leases;
  if (!Array.isArray(candidate)) return [];
  return candidate.flatMap((value) => {
    if (typeof value !== "object" || value === null || Array.isArray(value)) return [];
    const record = value as Record<string, unknown>;
    const angle = parseOrNull(referenceViewAngleIdSchema, record.angle);
    const wardrobe = parseOrNull(referenceViewWardrobeSchema, record.wardrobe);
    const attemptId = record.attemptId === null || typeof record.attemptId === "string" ? record.attemptId : null;
    return angle === null || wardrobe === null ? [] : [{ angle, wardrobe, attemptId }];
  });
}

export function payloadReferenceViewAttemptIds(payload: unknown): string[] {
  const candidate = objectPayload(payload).referenceViewAttemptIds;
  if (!Array.isArray(candidate)) return [];
  return [...new Set(candidate.filter((value): value is string => typeof value === "string" && value.length > 0))]
    .slice(0, 64);
}

export async function liveReferenceViewLeaseJobs(
  executor: ReferenceViewExecutor,
  characterId: string,
  now: Date,
  ownerId?: string,
  excludeJobId?: string,
): Promise<readonly ReferenceViewLeaseJob[]> {
  const rows = await executor
    .select({ id: jobs.id, ownerId: jobs.ownerId, payload: jobs.payload, heartbeatAt: jobs.heartbeatAt })
    .from(jobs)
    .where(and(
      eq(jobs.type, "reference_views"),
      inArray(jobs.status, ["queued", "running"]),
      gt(jobs.heartbeatAt, new Date(now.getTime() - JOB_STALE_MS)),
      sql`${jobs.payload} ->> 'characterId' = ${characterId}`,
      ownerId === undefined ? undefined : eq(jobs.ownerId, ownerId),
      excludeJobId === undefined ? undefined : ne(jobs.id, excludeJobId),
    ));
  return rows.filter((row) => payloadLeases(row.payload).length > 0);
}

/** Lock one live lease job before binding or settling an attempt. */
export async function lockLiveReferenceViewLeaseJob(
  tx: ReferenceViewTransaction,
  input: { characterId: string; ownerId: string; jobId: string },
  now: Date,
): Promise<ReferenceViewLeaseJob | null> {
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
  return job && payloadLeases(job.payload).length > 0 ? job : null;
}

/**
 * Whether one slot currently belongs to a heartbeat-live lease — a build's, or
 * a recovery's claim (`claimReferenceViewRecovery`). `excludeJobId` leaves out
 * the caller's own lease, so a recovery's commit does not find itself busy.
 */
export async function referenceViewSlotBusy(
  characterId: string,
  ownerId: string,
  view: ReferenceView,
  executor: ReferenceViewExecutor = db(),
  now: Date = new Date(),
  excludeJobId?: string,
): Promise<boolean> {
  const live = await liveReferenceViewLeaseJobs(executor, characterId, now, ownerId, excludeJobId);
  return live.some((job) => payloadLeases(job.payload).some((lease) => slotKey(lease) === slotKey(view)));
}

/** Every slot a heartbeat-live build holds a lease on, from jobs already read. */
export function leasedSlots(live: readonly ReferenceViewLeaseJob[]): ReferenceView[] {
  return live.flatMap((job) => payloadLeases(job.payload).map((lease) => ({ angle: lease.angle, wardrobe: lease.wardrobe })));
}

/**
 * Every slot that is building right now: leased by a heartbeat-live job, or
 * holding a pending current attempt. Read on the caller's connection, so a
 * write under the character lock sees what the lock serializes.
 */
export async function buildingReferenceViewSlots(
  executor: ReferenceViewExecutor,
  characterId: string,
  ownerId: string,
  now: Date = new Date(),
  excludeJobId?: string,
): Promise<ReferenceView[]> {
  const leased = leasedSlots(await liveReferenceViewLeaseJobs(executor, characterId, now, ownerId, excludeJobId));
  return [...leased, ...(await pendingReferenceViewSlots(executor, characterId))];
}

/** The slots holding a pending current attempt, on the caller's connection. */
export async function pendingReferenceViewSlots(executor: ReferenceViewExecutor, characterId: string): Promise<ReferenceView[]> {
  const pending = await executor
    .select({ angleId: characterReferenceViews.angleId, wardrobe: characterReferenceViews.wardrobe })
    .from(characterReferenceViews)
    .where(and(
      eq(characterReferenceViews.characterId, characterId),
      eq(characterReferenceViews.current, true),
      eq(characterReferenceViews.status, "pending"),
    ));
  return pending.flatMap((row) => {
    const angle = parseOrNull(referenceViewAngleIdSchema, row.angleId);
    const wardrobe = parseOrNull(referenceViewWardrobeSchema, row.wardrobe);
    return angle === null || wardrobe === null ? [] : [{ angle, wardrobe }];
  });
}

/**
 * Whether any reference-view build is live for this character — a slot leased
 * by a heartbeat-live job, or a pending current attempt. A body-image write
 * waits while this is true: every view it renders sends, or records, the body
 * images, so changing them mid-build strands the renders already admitted and
 * charged. Read on the caller's connection, so a write under the character lock
 * sees what the lock serializes.
 */
export async function referenceViewBuildLive(
  characterId: string,
  ownerId: string,
  executor: ReferenceViewExecutor = db(),
  now: Date = new Date(),
): Promise<boolean> {
  return (await buildingReferenceViewSlots(executor, characterId, ownerId, now)).length > 0;
}

/**
 * Whether replacing this slot's view must wait: the slot itself belongs to a
 * live build, or a view built from it — directly or through another — is
 * building (`referenceViewDescendantBusy`). Replacing the upstream mid-render
 * would let those renders land stale, paid for and offered by Build again, so
 * an upload, a restoration and a regeneration of the slot all answer `busy`.
 * `excludeJobId` leaves out the caller's own lease (`referenceViewSlotBusy`).
 */
export async function referenceViewReplacementBusy(
  characterId: string,
  ownerId: string,
  view: ReferenceView,
  executor: ReferenceViewExecutor = db(),
  now: Date = new Date(),
  excludeJobId?: string,
): Promise<boolean> {
  if (await referenceViewSlotBusy(characterId, ownerId, view, executor, now, excludeJobId)) return true;
  return referenceViewDescendantBusy(view, await buildingReferenceViewSlots(executor, characterId, ownerId, now, excludeJobId));
}

export async function liveLeaseForAttempt(
  tx: ReferenceViewTransaction,
  input: { jobId: string; characterId: string; ownerId: string; viewId: string },
): Promise<{ job: ReferenceViewLeaseJob; lease: ReferenceViewLease } | null> {
  const job = await lockLiveReferenceViewLeaseJob(tx, input, new Date());
  if (!job) return null;
  const lease = payloadLeases(job.payload).find((candidate) => candidate.attemptId === input.viewId);
  return lease ? { job, lease } : null;
}

export async function releaseReferenceViewLease(
  tx: ReferenceViewTransaction,
  job: ReferenceViewLeaseJob,
  viewId: string,
): Promise<void> {
  await tx
    .update(jobs)
    .set({
      payload: {
        ...objectPayload(job.payload),
        leases: payloadLeases(job.payload).filter((candidate) => candidate.attemptId !== viewId),
      },
    })
    .where(and(eq(jobs.id, job.id), eq(jobs.status, "running")));
}
