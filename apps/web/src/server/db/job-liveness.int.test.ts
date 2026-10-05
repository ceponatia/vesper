import { eq, inArray } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { hasLiveCharacterJob, hasLiveChatJob, JOB_STALE_MS, liveCharacterJobId, type JobType } from "./job-liveness";
import { db, jobs, type DbWriter } from "@/server/db";
import { queueDepth } from "../api/backpressure";
import { endTestPool, probeIntegrationDb, purgeOwnerRows, seedTestUser } from "@/server/test-support";

// Integration suite for the one-live-per-chat dedupe. The behavior that matters
// is the STALENESS bound (owner report 2026-08-02): a Fly deploy killed a
// `chat_scene_image` job mid-render, its row stayed `running` forever, and the
// unbounded dedupe refused every later render in that chat — a spinner that
// could never finish. Only a real database exercises the age predicate.

const ready = await probeIntegrationDb("job-liveness.int.test", "jobs");

let owner = "";
const CHAT = "job-liveness-chat";

async function clearJobs(): Promise<void> {
  if (owner) await db().delete(jobs).where(inArray(jobs.ownerId, [owner]));
}

/** Insert a `running` job whose last heartbeat was `ageMs` ago. */
async function insertRunning(ageMs: number, createdAgeMs = ageMs): Promise<void> {
  await db()
    .insert(jobs)
    .values({
      type: "chat_scene_image",
      status: "running",
      ownerId: owner,
      payload: { chatId: CHAT },
      attempts: 1,
      createdAt: new Date(Date.now() - createdAgeMs),
      startedAt: new Date(Date.now() - createdAgeMs),
      heartbeatAt: new Date(Date.now() - ageMs),
    });
}

beforeAll(async () => {
  if (ready) owner = (await seedTestUser("job-liveness")).id;
});

beforeEach(clearJobs);

afterAll(async () => {
  if (ready) await purgeOwnerRows([owner]);
  await endTestPool();
});

describe.skipIf(!ready)("hasLiveChatJob", () => {
  it("reports no live job when the chat has none", async () => {
    expect(await hasLiveChatJob("chat_scene_image", CHAT)).toBe(false);
  });

  it("sees a fresh running job", async () => {
    await insertRunning(1_000);
    expect(await hasLiveChatJob("chat_scene_image", CHAT)).toBe(true);
  });

  it("ignores a job orphaned past the staleness bound", async () => {
    await insertRunning(JOB_STALE_MS + 60_000);
    expect(await hasLiveChatJob("chat_scene_image", CHAT)).toBe(false);
  });

  it("keeps an old job live while its heartbeat remains fresh", async () => {
    const before = await queueDepth();
    await insertRunning(1_000, JOB_STALE_MS + 60_000);
    expect(await hasLiveChatJob("chat_scene_image", CHAT)).toBe(true);
    expect(await queueDepth()).toBe(before + 1);
  });

  it("drops a recent-created job from queue depth after its heartbeat expires", async () => {
    const before = await queueDepth();
    await insertRunning(JOB_STALE_MS + 60_000, 1_000);
    expect(await queueDepth()).toBe(before);
  });

  it("is scoped by type and by chat", async () => {
    await insertRunning(1_000);
    expect(await hasLiveChatJob("chat_summary", CHAT)).toBe(false);
    expect(await hasLiveChatJob("chat_scene_image", "another-chat")).toBe(false);
  });

  it("ignores a settled job", async () => {
    await db()
      .insert(jobs)
      .values({
        type: "chat_scene_image",
        status: "done",
        ownerId: owner,
        payload: { chatId: CHAT },
        attempts: 1,
        finishedAt: new Date(),
      });
    expect(await hasLiveChatJob("chat_scene_image", CHAT)).toBe(false);
  });
});

/**
 * The character-keyed reading (#715). Identity-pack preparation hands it to the
 * owner job-slot claim as its `existing` read, so the dedupe and the cap's count
 * are one decision under the owner's lock. What the claim needs from it is the
 * live job's id, scoped to this character's payload key, and a read made through
 * the claim's own transaction: a read that ignored the transaction it was handed
 * would hold a second pool connection while the claim's is parked on the lock,
 * and enough concurrent claimants would exhaust the pool with the lock holder
 * waiting on it. The staleness bound and the chat key are the cases above — the
 * two readings share one query, so only what differs is pinned here.
 */
describe.skipIf(!ready)("liveCharacterJobId", () => {
  const CHARACTER = "job-liveness-character";

  /** Insert a `running` job for `CHARACTER` (an `identity_pack` with a fresh heartbeat unless `over` says otherwise); returns its id. */
  async function insertCharacterJob(
    over: { type?: JobType; payload?: Record<string, unknown>; ageMs?: number } = {},
    writer: DbWriter = db(),
  ): Promise<string> {
    const [row] = await writer
      .insert(jobs)
      .values({
        type: over.type ?? "identity_pack",
        status: "running",
        ownerId: owner,
        payload: over.payload ?? { characterId: CHARACTER },
        attempts: 1,
        heartbeatAt: new Date(Date.now() - (over.ageMs ?? 1_000)),
      })
      .returning({ id: jobs.id });
    if (row === undefined) throw new Error("jobs insert returned no row");
    return row.id;
  }

  it("returns the id of the character's live job, and null once it settles", async () => {
    expect(await liveCharacterJobId("identity_pack", CHARACTER)).toBeNull();
    expect(await hasLiveCharacterJob("identity_pack", CHARACTER)).toBe(false);

    const id = await insertCharacterJob();
    expect(await liveCharacterJobId("identity_pack", CHARACTER)).toBe(id);
    expect(await hasLiveCharacterJob("identity_pack", CHARACTER)).toBe(true);

    await db().update(jobs).set({ status: "done", finishedAt: new Date() }).where(eq(jobs.id, id));
    expect(await liveCharacterJobId("identity_pack", CHARACTER)).toBeNull();
    expect(await hasLiveCharacterJob("identity_pack", CHARACTER)).toBe(false);
  });

  it("answers only for this character's payload key, this type and a fresh heartbeat", async () => {
    await insertCharacterJob({ type: "avatar" });
    await insertCharacterJob({ payload: { characterId: "another-character" } });
    // A chat-keyed payload carrying the same value is not a character's job.
    await insertCharacterJob({ payload: { chatId: CHARACTER } });
    await insertCharacterJob({ ageMs: JOB_STALE_MS + 60_000 });
    expect(await liveCharacterJobId("identity_pack", CHARACTER)).toBeNull();
    expect(await hasLiveCharacterJob("identity_pack", CHARACTER)).toBe(false);

    // And among those decoys it names the one live job, not merely any row.
    const live = await insertCharacterJob();
    expect(await liveCharacterJobId("identity_pack", CHARACTER)).toBe(live);
  });

  it("reads through the transaction it is handed, not through the pool", async () => {
    const seen = await db().transaction(async (tx) => {
      const inserted = await insertCharacterJob({}, tx);
      return {
        inserted,
        throughTransaction: await liveCharacterJobId("identity_pack", CHARACTER, tx),
        // Uncommitted: only the transaction that wrote the row can see it yet.
        throughPool: await liveCharacterJobId("identity_pack", CHARACTER),
      };
    });
    expect(seen.throughTransaction).toBe(seen.inserted);
    expect(seen.throughPool).toBeNull();
  });
});
