import { eq, inArray, sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { activeJobCount, claimJobSlot, JOB_SLOT_STALE_MS, MAX_CONCURRENT_JOBS_PER_USER } from "./concurrency";
import { db, jobs } from "@/server/db";
import { endTestPool, probeIntegrationDb, purgeOwnerRows, seedTestUser } from "@/server/test-support";

// Integration suite for the per-user concurrency cap. The cap is enforced by a
// conditional INSERT rather than a read-then-write, so the case that matters is
// parallel submits — which only a real database can exercise. The cap itself is
// `claimOwnerJobSlot` in `server/db/job-slots.ts`, shared with the reference-view
// recovery claim (its suite drives it inside a character-locked transaction) and
// with identity-pack preparation (`images/identity-packs.int.test.ts` drives it
// against the one-live-per-character read); this suite reaches it through
// `claimJobSlot`, which adds the request-id and active-dedupe-key convergence.

const ready = await probeIntegrationDb("concurrency.int.test", "jobs");

let ownerA = "";
let ownerB = "";

async function clearJobs(): Promise<void> {
  const owners = [ownerA, ownerB].filter(Boolean);
  if (owners.length > 0) await db().delete(jobs).where(inArray(jobs.ownerId, owners));
}

afterAll(async () => {
  if (ready) await purgeOwnerRows([ownerA, ownerB]);
  await endTestPool();
});

describe.skipIf(!ready)("per-user job concurrency cap", () => {
  beforeAll(async () => {
    ownerA = (await seedTestUser("conc-a")).id;
    ownerB = (await seedTestUser("conc-b")).id;
  });

  beforeEach(clearJobs);

  const claim = (ownerId: string) => claimJobSlot({ ownerId, type: "entity_image", payload: { probe: true } });

  it("admits work up to the cap", async () => {
    for (let i = 0; i < MAX_CONCURRENT_JOBS_PER_USER; i++) {
      expect((await claim(ownerA)).ok).toBe(true);
    }
    expect(await activeJobCount(ownerA)).toBe(MAX_CONCURRENT_JOBS_PER_USER);
  });

  it("refuses the next claim, reporting the active count and the cap", async () => {
    for (let i = 0; i < MAX_CONCURRENT_JOBS_PER_USER; i++) await claim(ownerA);
    const refused = await claim(ownerA);
    expect(refused.ok).toBe(false);
    if (!refused.ok) {
      expect(refused.active).toBe(MAX_CONCURRENT_JOBS_PER_USER);
      expect(refused.limit).toBe(MAX_CONCURRENT_JOBS_PER_USER);
    }
  });

  it("writes no row when a claim is refused", async () => {
    for (let i = 0; i < MAX_CONCURRENT_JOBS_PER_USER + 5; i++) await claim(ownerA);
    expect(await activeJobCount(ownerA)).toBe(MAX_CONCURRENT_JOBS_PER_USER);
  });

  it("isolates owners — one account saturating the queue does not block another", async () => {
    for (let i = 0; i < MAX_CONCURRENT_JOBS_PER_USER; i++) await claim(ownerA);
    expect((await claim(ownerA)).ok).toBe(false);
    expect((await claim(ownerB)).ok).toBe(true);
  });

  it("holds the cap under parallel submits — the race a read-then-write would lose", async () => {
    const attempts = MAX_CONCURRENT_JOBS_PER_USER * 5;
    const results = await Promise.all(Array.from({ length: attempts }, () => claim(ownerA)));
    expect(results.filter((r) => r.ok)).toHaveLength(MAX_CONCURRENT_JOBS_PER_USER);
    expect(await activeJobCount(ownerA)).toBe(MAX_CONCURRENT_JOBS_PER_USER);
  });

  it("frees a slot when work finishes", async () => {
    const first = await claim(ownerA);
    for (let i = 1; i < MAX_CONCURRENT_JOBS_PER_USER; i++) await claim(ownerA);
    expect((await claim(ownerA)).ok).toBe(false);

    if (first.ok) {
      await db().update(jobs).set({ status: "done", finishedAt: new Date() }).where(eq(jobs.id, first.jobId));
    }
    expect((await claim(ownerA)).ok).toBe(true);
  });

  it("does not count a job orphaned by a crash forever", async () => {
    for (let i = 0; i < MAX_CONCURRENT_JOBS_PER_USER; i++) await claim(ownerA);
    expect((await claim(ownerA)).ok).toBe(false);

    // Age every heartbeat past the staleness window, as a crashed runner would leave them.
    await db()
      .update(jobs)
      .set({ heartbeatAt: new Date(Date.now() - JOB_SLOT_STALE_MS - 60_000) })
      .where(eq(jobs.ownerId, ownerA));

    expect(await activeJobCount(ownerA)).toBe(0);
    expect((await claim(ownerA)).ok).toBe(true);
  });

  it("keeps an old job active and deduped while its heartbeat is recent", async () => {
    const root = crypto.randomUUID();
    const key = `media:${root}`;
    const first = await claimJobSlot({
      ownerId: ownerA,
      type: "entity_image",
      requestedJobId: crypto.randomUUID(),
      activeDedupeKey: key,
      payload: { probe: true },
    });
    expect(first.ok).toBe(true);
    if (!first.ok) return;

    await db()
      .update(jobs)
      .set({
        createdAt: new Date(Date.now() - JOB_SLOT_STALE_MS - 60_000),
        heartbeatAt: new Date(),
      })
      .where(eq(jobs.id, first.jobId));

    expect(await activeJobCount(ownerA)).toBe(1);
    const duplicate = await claimJobSlot({
      ownerId: ownerA,
      type: "entity_image",
      requestedJobId: crypto.randomUUID(),
      activeDedupeKey: key,
      payload: { probe: true },
    });
    expect(duplicate).toEqual({ ok: true, jobId: first.jobId, inserted: false });
  });

  // The convergence read runs under the owner's lock BEFORE the count. A retry
  // of a request that already holds a slot, or a second request for work that
  // is already in flight, must come back as that row rather than be refused for
  // a cap its own row is part of.
  it("converges a repeated request id or an active dedupe key on its own row even at a full cap", async () => {
    const requestedJobId = crypto.randomUUID();
    const key = `media:${crypto.randomUUID()}`;
    const first = await claimJobSlot({
      ownerId: ownerA,
      type: "entity_image",
      requestedJobId,
      activeDedupeKey: key,
      payload: { probe: true },
    });
    expect(first).toEqual({ ok: true, jobId: requestedJobId, inserted: true });
    for (let i = 1; i < MAX_CONCURRENT_JOBS_PER_USER; i++) await claim(ownerA);
    expect((await claim(ownerA)).ok).toBe(false);
    expect(await activeJobCount(ownerA)).toBe(MAX_CONCURRENT_JOBS_PER_USER);

    const retry = await claimJobSlot({ ownerId: ownerA, type: "entity_image", requestedJobId, payload: { probe: true } });
    const sibling = await claimJobSlot({
      ownerId: ownerA,
      type: "entity_image",
      requestedJobId: crypto.randomUUID(),
      activeDedupeKey: key,
      payload: { probe: true },
    });

    expect(retry).toEqual({ ok: true, jobId: requestedJobId, inserted: false });
    expect(sibling).toEqual({ ok: true, jobId: requestedJobId, inserted: false });
    expect(await activeJobCount(ownerA)).toBe(MAX_CONCURRENT_JOBS_PER_USER);
  });

  it("stores the owner and payload it was given", async () => {
    const claimed = await claim(ownerA);
    expect(claimed.ok).toBe(true);
    if (!claimed.ok) return;
    const [row] = await db().select().from(jobs).where(eq(jobs.id, claimed.jobId));
    expect(row?.ownerId).toBe(ownerA);
    expect(row?.status).toBe("running");
    expect(row?.type).toBe("entity_image");
    expect(row?.payload).toEqual({ probe: true });
  });

  it("leaves ownerless system jobs uncapped", async () => {
    // Engine/system work carries no owner and must not be throttled by, or
    // count against, any account's cap.
    await db().insert(jobs).values(
      Array.from({ length: MAX_CONCURRENT_JOBS_PER_USER + 3 }, () => ({
        type: "image_sweep" as const,
        status: "running" as const,
        payload: {},
      })),
    );
    expect((await claim(ownerA)).ok).toBe(true);
    await db().delete(jobs).where(sql`"jobs"."owner_id" is null and "jobs"."type" = 'image_sweep'`);
  });
});
