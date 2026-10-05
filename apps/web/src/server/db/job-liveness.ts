import { and, eq, gt, inArray, lt, sql } from "drizzle-orm";
import { db, type Db } from "./client";
import { jobs } from "./schema";

/**
 * "Is a job of this type already in flight for this chat?" — the one-live-per-chat
 * dedupe every detached enqueue path shares (scene render, scene sketch, summary
 * fold, meanwhile pass, look/place mints).
 *
 * The subtle part is the STALENESS bound. A job row only reaches a terminal
 * status because the process that started it lives long enough to write one
 * (`server/api/jobs.ts` settles it in a `.then`/`.catch`); nothing reclaims a row
 * whose process died. A Fly deploy replaces the machine mid-render, and the row
 * it was running stays `running` forever.
 *
 * Unbounded, that permanently wedges the feature for that chat: the dedupe keeps
 * seeing a live job, so every later request is refused and the client's
 * "rendering" flag never clears — the user sees a spinner that can never finish
 * (owner report 2026-08-02: a chat scene image killed by a deploy, one second
 * into its render, wedged that chat's scene rendering for good).
 *
 * So liveness is bounded exactly as the per-user concurrency cap already bounds
 * its slot count (`job-slots.ts` — same constant, same reasoning):
 * a job whose heartbeat is older than {@link JOB_STALE_MS} is presumed dead and
 * no longer blocks a new one. Active runners refresh that timestamp, so a long
 * healthy render keeps its lease while a dead process releases it.
 */

/**
 * How long a `queued`/`running` row may go without a heartbeat and remain live.
 */
export const JOB_STALE_MS = 15 * 60_000;

/** Refresh cadence for API-launched jobs whose leases are measured from `heartbeat_at`. */
export const JOB_HEARTBEAT_INTERVAL_MS = 30_000;

/** The chat-scoped job types that dedupe one-live-per-chat. */
export type JobType = (typeof jobs.$inferSelect)["type"];

/**
 * Fail every `queued`/`running` row whose heartbeat expired. Nothing re-drives
 * this table (a `queued` row is kicked in-process the moment it is inserted, and
 * only that process ever settles it), so a heartbeat past the bound is orphaned.
 *
 * The staleness bound already makes those rows harmless; this is the bookkeeping half,
 * so the table reads honestly and an operator looking at `running` sees work that is
 * actually running. Runs from the periodic sweep (`images/sweep-schedule.ts`). Returns
 * how many rows were reclaimed.
 */
export async function reclaimOrphanedJobs(now: Date = new Date()): Promise<number> {
  const reclaimed = await db()
    .update(jobs)
    .set({
      status: "failed",
      error: "orphaned (the process that started it never settled it); reclaimed by the sweep",
      finishedAt: now,
    })
    .where(
      and(
        inArray(jobs.status, ["queued", "running"]),
        lt(jobs.heartbeatAt, new Date(now.getTime() - JOB_STALE_MS)),
      ),
    )
    .returning({ id: jobs.id });
  return reclaimed.length;
}

/**
 * Whether a non-stale `queued`/`running` job of `type` exists for `chatId`.
 * Callers use it both as the enqueue dedupe and (for the scene lane) as the
 * client's "still rendering" flag, so the same staleness rule governs both.
 *
 * Read from the PAYLOAD, not from the first-class `jobs.chat_id` column, and
 * deliberately so: every chat-lane enqueue writes the id to both, the payload is
 * the reading the character dedupe below shares, and a chat-scoped row can only
 * be live while its chat exists (the column's `ON DELETE CASCADE` takes the row
 * with the chat). The two readings therefore agree on every row this predicate
 * can see.
 */
export function hasLiveChatJob(type: JobType, chatId: string): Promise<boolean> {
  return liveJobIdForSubject(type, "chatId", chatId).then((id) => id !== null);
}

/**
 * The same liveness keyed on a CHARACTER — the portrait studio's "still
 * rendering" read, and (as {@link liveCharacterJobId}) identity-pack
 * preparation's one live derivation per character: a user accepting three
 * portraits in a row must not start three derivations of the same face.
 *
 * Same staleness bound, for the same reason: a deploy that kills a derivation
 * mid-flight must not wedge that character's pack forever.
 */
export function hasLiveCharacterJob(type: JobType, characterId: string): Promise<boolean> {
  return liveCharacterJobId(type, characterId).then((id) => id !== null);
}

/**
 * The live job itself, for a caller that converges on it rather than only
 * declining: identity-pack preparation's job-slot claim reads it as its
 * `existing` row (`claimOwnerJobSlot`), under the owner's lock and through the
 * claim's own transaction, so the dedupe and the cap's count are one serialized
 * decision. Null when nothing of `type` is live for the character.
 */
export function liveCharacterJobId(
  type: JobType,
  characterId: string,
  executor: JobLivenessReader = db(),
): Promise<string | null> {
  return liveJobIdForSubject(type, "characterId", characterId, executor);
}

/** The payload id fields a one-live-per-subject dedupe may key on. */
type LiveJobSubject = "chatId" | "characterId";

/** Where a liveness read runs: standalone, or inside a caller's transaction. */
type JobLivenessReader = Db | Parameters<Parameters<Db["transaction"]>[0]>[0];

/**
 * The shared query behind both dedupes. The payload key is interpolated with
 * `sql.raw` because `jsonb ->> $1` is ambiguous to Postgres (the operator is
 * overloaded on `text` and `integer`, so an untyped bind parameter fails to
 * resolve); the value can only ever be a member of the closed union above, so
 * nothing user-supplied reaches the statement text.
 */
function liveJobIdForSubject(
  type: JobType,
  subject: LiveJobSubject,
  id: string,
  executor: JobLivenessReader = db(),
): Promise<string | null> {
  return executor
    .select({ id: jobs.id })
    .from(jobs)
    .where(
      and(
        eq(jobs.type, type),
        inArray(jobs.status, ["queued", "running"]),
        gt(jobs.heartbeatAt, new Date(Date.now() - JOB_STALE_MS)),
        sql`${jobs.payload} ->> ${sql.raw(`'${subject}'`)} = ${id}`,
      ),
    )
    .limit(1)
    .then(([row]) => row?.id ?? null);
}
