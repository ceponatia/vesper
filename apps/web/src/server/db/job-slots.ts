import { and, count, eq, gt, inArray, sql } from "drizzle-orm";
import { db, type Db } from "./client";
import { JOB_STALE_MS, type JobType } from "./job-liveness";
import { jobs } from "./schema";

/**
 * **THE PER-OWNER JOB SLOT** — how much background work one account may have in
 * flight at once, and the one place a claim is admitted against that number.
 *
 * Per-minute limits bound how often a user may *start* work; they say nothing
 * about how much can be in flight at once. Twenty image renders submitted inside
 * one window are twenty simultaneous provider calls, and a paid-output recovery's
 * download and decode can hold a worker for minutes, so the queue needs its own
 * ceiling.
 *
 * The cap is a count, never a counter: the owner's `queued`/`running` `jobs`
 * rows whose heartbeat is within {@link JOB_STALE_MS}. A job orphaned by a crash
 * stops costing its owner a slot once its heartbeat goes stale, so a lost job is
 * self-healing without a reaper process, and the one-live-per-chat dedupe
 * (`job-liveness.ts`) reads "in flight" by the same bound.
 *
 * Four claims admit owned work here, each inside its own caller's transaction,
 * under ONE advisory lock per owner:
 *
 * - `claimJobSlot` (`server/api/concurrency.ts`), for every job a route starts;
 * - the reference-view recovery claim (`server/images/reference-view-store.ts`),
 *   which must insert its row in the same transaction as its character lock;
 * - ordinary paid-output recovery (`server/images/image-output-recovery.ts`),
 *   which commits its image-token claim with the inserted job row;
 * - identity-pack preparation (`server/images/identity-pack-preparation.ts`),
 *   whose one-live-per-character dedupe is its `existing` read, so the dedupe
 *   and the count are one decision under the same lock.
 *
 * Why a lock, and not the conditional insert alone: at READ COMMITTED each
 * parallel statement's subquery counts against a snapshot that excludes the
 * other in-flight uncommitted inserts, so twenty simultaneous submits can all
 * read "under the cap" and all insert (observed: 13 of 20 admitted at a cap of
 * 4). `pg_advisory_xact_lock` serializes claims per owner — the race the UI
 * actually produces (several renders fired at once) queues on the lock, and the
 * second claimant counts the first's committed row. The lock releases with the
 * transaction, and distinct owners never contend. The conditional insert stays
 * as the in-transaction check, so a refusal writes nothing.
 *
 * **Lock order: an optional resource row, then this lock; or this lock, then
 * one guarded resource-row write; then nothing.** A claim's
 * transaction may already hold a `characters` row lock (`withReferenceViewLock`)
 * when it takes the job-slot lock. Ordinary paid-output recovery takes the
 * other shape: owner lock and job insert first, then one guarded `images`
 * update in the same transaction. No path takes that image row and then waits
 * on the job-slot lock, and no claimant waits on another advisory lock, so
 * either shape stays acyclic.
 */

/** In-flight jobs one owner may have at once. */
export const MAX_CONCURRENT_JOBS_PER_USER = 4;

/** The transaction a claim runs in. A root client would release the lock with each statement. */
type JobSlotTransaction = Parameters<Parameters<Db["transaction"]>[0]>[0];

/** Where a count may be read: standalone, or inside a claim's transaction under its lock. */
type JobSlotReader = Db | JobSlotTransaction;

export type JobSlotClaim =
  | { readonly ok: true; readonly jobId: string; readonly inserted: boolean }
  | { readonly ok: false; readonly active: number; readonly limit: number };

/** The `running` row a claim inserts when the owner has a slot free. */
export interface OwnedJobRow {
  /** Supplied by the caller, so a stable request id converges on the same row. */
  readonly id: string;
  readonly ownerId: string;
  readonly type: JobType;
  readonly payload: Record<string, unknown>;
  /** The conversation the work belongs to, or null for work that belongs to none. */
  readonly chatId: string | null;
}

export interface ClaimOwnerJobSlotOptions {
  /** The owner's cap. Defaults to {@link MAX_CONCURRENT_JOBS_PER_USER}. */
  readonly limit?: number;
  /**
   * Read under the lock, before the count: the id of a row this claim converges
   * on instead of taking a slot (an idempotent retry, an active dedupe key), or
   * null to count and insert. It must read through the claim's own transaction.
   */
  readonly existing?: () => Promise<string | null>;
}

/** Active (queued or running, non-stale) background jobs for one owner. */
export async function activeJobCount(ownerId: string, executor: JobSlotReader = db()): Promise<number> {
  const [row] = await executor
    .select({ active: count() })
    .from(jobs)
    .where(
      and(
        eq(jobs.ownerId, ownerId),
        inArray(jobs.status, ["queued", "running"]),
        gt(jobs.heartbeatAt, new Date(Date.now() - JOB_STALE_MS)),
      ),
    );
  return row?.active ?? 0;
}

/**
 * Take one slot of the owner's cap inside `tx`: the owner's job-slot lock first,
 * then the caller's `existing` read, then the count and the insert as one
 * conditional statement. A refusal inserts nothing and reports the count it was
 * refused at, read under the same lock. The lock is held until `tx` ends, so the
 * caller's commit is what makes the new row visible to the next claimant.
 */
export async function claimOwnerJobSlot(
  tx: JobSlotTransaction,
  row: OwnedJobRow,
  options: ClaimOwnerJobSlotOptions = {},
): Promise<JobSlotClaim> {
  const limit = options.limit ?? MAX_CONCURRENT_JOBS_PER_USER;
  await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${`job_slot:${row.ownerId}`}, 0))`);
  const existing = options.existing === undefined ? null : await options.existing();
  if (existing !== null) return { ok: true, jobId: existing, inserted: false };

  const staleCutoff = sql`now() - ${JOB_STALE_MS} * interval '1 millisecond'`;
  const inserted = await tx.execute(sql`
    INSERT INTO "jobs" ("id", "type", "status", "owner_id", "payload", "attempts", "started_at", "heartbeat_at", "chat_id")
    SELECT ${row.id}, ${row.type}, 'running', ${row.ownerId}, ${JSON.stringify(row.payload)}::jsonb, 1, now(), now(), ${row.chatId}::text
    WHERE (
      SELECT count(*) FROM "jobs"
      WHERE "jobs"."owner_id" = ${row.ownerId}
        AND "jobs"."status" IN ('queued', 'running')
        AND "jobs"."heartbeat_at" > ${staleCutoff}
    ) < ${limit}
    RETURNING "id"
  `);
  if (inserted.rows.length > 0) return { ok: true, jobId: row.id, inserted: true };
  return { ok: false, active: await activeJobCount(row.ownerId, tx), limit };
}
