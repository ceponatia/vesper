import { and, eq, gt, inArray, sql } from "drizzle-orm";
import { claimOwnerJobSlot, db, jobs, JOB_STALE_MS, type JobSlotClaim } from "@/server/db";
import { newId } from "@/lib/ids";
import type { ApiJobType } from "./job-types";

/**
 * Per-user concurrency caps for background work, as the jobs API claims them.
 *
 * The cap itself — its size, its count and the per-owner lock that makes the
 * count hold under concurrency — is `server/db/job-slots.ts`, shared with every
 * other claim that admits owned work (the reference-view recovery claim takes a
 * slot inside its own character-locked transaction). This module adds what a
 * route's job start needs on top: a stable request id and an active dedupe key
 * that converge on an existing row instead of taking a second slot.
 */

export { activeJobCount, MAX_CONCURRENT_JOBS_PER_USER, type JobSlotClaim } from "@/server/db";

/**
 * A job orphaned by a crash keeps `status = 'running'` forever. Counting only
 * recent rows means a lost job costs its owner a slot for this long instead of
 * permanently — self-healing without a reaper process.
 *
 * The same cutoff bounds the one-live-per-chat enqueue dedupe (`server/db/
 * job-liveness.ts`), so the two readings of "in flight" can never drift apart —
 * an orphan that no longer costs a slot must not still block a re-render.
 */
export const JOB_SLOT_STALE_MS = JOB_STALE_MS;

const ACTIVE_STATUSES = ["queued", "running"] as const;

export interface ClaimJobSlotInput {
  readonly ownerId: string;
  readonly type: ApiJobType;
  readonly payload: Record<string, unknown>;
  /** Stable caller request id. An existing row converges without a new slot. */
  readonly requestedJobId?: string;
  /** While active, one job with this owner/type key is admitted. */
  readonly activeDedupeKey?: string;
  /**
   * The conversation this work belongs to, written to the first-class `chat_id`
   * column so the row dies with its chat. Absent for work that belongs to no
   * conversation, which stores null.
   */
  readonly chatId?: string;
  readonly limit?: number;
}

/**
 * Insert a running job row only if the owner is under their concurrency cap
 * (`claimOwnerJobSlot`, which owns the per-owner lock and why it is needed).
 *
 * Its own transaction holds no character lock. Under the owner's lock it first
 * looks for a row this claim converges on — the requested id already inserted,
 * or a live job carrying the same active dedupe key — and only then counts and
 * inserts, so two concurrent claims with one key admit one row.
 */
export async function claimJobSlot(input: ClaimJobSlotInput): Promise<JobSlotClaim> {
  const payload = input.activeDedupeKey
    ? { ...input.payload, _activeDedupeKey: input.activeDedupeKey }
    : input.payload;

  return db().transaction((tx) => claimOwnerJobSlot(
    tx,
    {
      id: input.requestedJobId ?? newId(),
      ownerId: input.ownerId,
      type: input.type,
      payload,
      chatId: input.chatId ?? null,
    },
    {
      limit: input.limit,
      existing: async () => {
        if (input.requestedJobId) {
          const [existing] = await tx.select({ id: jobs.id }).from(jobs).where(eq(jobs.id, input.requestedJobId)).limit(1);
          if (existing) return existing.id;
        }
        if (input.activeDedupeKey) {
          const [active] = await tx.select({ id: jobs.id }).from(jobs).where(and(
            eq(jobs.ownerId, input.ownerId),
            eq(jobs.type, input.type),
            inArray(jobs.status, [...ACTIVE_STATUSES]),
            gt(jobs.heartbeatAt, new Date(Date.now() - JOB_SLOT_STALE_MS)),
            sql`${jobs.payload} ->> '_activeDedupeKey' = ${input.activeDedupeKey}`,
          )).limit(1);
          if (active) return active.id;
        }
        return null;
      },
    },
  ));
}
