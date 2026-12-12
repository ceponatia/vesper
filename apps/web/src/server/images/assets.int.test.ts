import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import fs from "node:fs/promises";
import path from "node:path";
import { and, eq, inArray } from "drizzle-orm";
import { DiagnosticCollector } from "@/contracts/diagnostics";
import {
  attr,
  endTestPool,
  makeProfile,
  probeIntegrationDb,
  purgeOwnerRows,
  seedTestUser,
  testPngBuffer,
  testPngDataUrl,
  withTempDataRoot,
  type TempDataRoot,
} from "@/server/test-support";
import type { CharacterProfile } from "@/contracts/world/profile";
import { CIVITAI_QWEN_IMAGE_21_SLUG } from "@vesper/image-system/catalog";
import { hasImageProviderForModel, isDemoMode, recordPaidRenderOutput, replicateClient } from "../ai";
import { checkStorageQuota } from "../api/quota";
import { characterChats, characters, db, images, items, JOB_STALE_MS, locations } from "../db";
import { absoluteImagePath, dataRoot } from "./paths";
import {
  createImageAsset,
  discardStagedWebp,
  failImage,
  GALLERY_IMAGE_KINDS,
  imageMeta,
  recordPendingRenderOutput,
  refreshRenderLease,
  RENDER_ATTEMPT_META_KEY,
  RENDER_LEASE_META_KEY,
  readImageBytes,
  saveImageBuffer,
  stageWebp,
  writeWebpAtomic,
  type ImageRow,
} from "./asset-storage";
import { deleteOwnedImage, deleteOwnedImages } from "./asset-deletion";
import { planFailedImageRetirement, purgeRetiredFailedRows, reclaimStalePendingRows, sweepOrphans } from "./asset-maintenance";
import { ImageProduceError, runImagePipeline } from "./assets";
import { paidOutputOffer } from "./paid-output";
import { cloneEntityImages } from "./asset-clone";
import { monogramSvg } from "./monogram";
import { generateAvatar, generateAvatarsBatch } from "./avatar";
import { renderChatPlaceImage } from "./chat-look";
import { generateEntityImage, generateEntityImagesBatch, missingEntityImageIds, publishItemReferenceImage } from "./entity";
import { uploadAvatar } from "./upload";
import { uploadItemReference } from "./item-reference";
import { generateVariant, promoteVariant } from "./variants";

vi.mock("../ai", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../ai")>();
  return {
    ...actual,
    hasImageProviderForModel: vi.fn(actual.hasImageProviderForModel),
    isDemoMode: vi.fn(actual.isDemoMode),
    replicateClient: vi.fn(actual.replicateClient),
  };
});

// Exercises the full row-before-file protocol and the demo-mode pipelines
// against DATABASE_URL. Self-skips when the database is unreachable, except
// with required database probes (`REQUIRE_INTEGRATION_DB=true`), where it fails.

const ready = await probeIntegrationDb("images assets.int.test", "images");

let temp: TempDataRoot | undefined;
let userId = "";
/** Owners seeded per sweep case, so each case's counters see only its own rows. */
const sweepOwners: string[] = [];

const MINUTE = 60_000;

beforeAll(async () => {
  if (!ready) return;
  temp = await withTempDataRoot("vesper-images-int");
  userId = (await seedTestUser("images-int")).id;
});

afterAll(async () => {
  // Files first, then rows: nothing below reads the sandbox, and restoring
  // DATA_ROOT before the database work keeps the env untouched even if a delete
  // throws. `cleanup` restores the PREVIOUS DATA_ROOT rather than deleting it.
  await temp?.cleanup();
  await purgeOwnerRows([userId, ...sweepOwners]);
  await endTestPool();
});

async function sweepOwner(prefix: string): Promise<string> {
  const id = (await seedTestUser(prefix)).id;
  sweepOwners.push(id);
  return id;
}

/**
 * A `pending` row reserved `ageMs` before `now`, carrying a render lease last
 * beaten `leaseAgeMs` before `now` — or no lease at all, the shape a direct
 * `createImageAsset` caller leaves.
 */
async function pendingRowAt(ownerId: string, now: Date, ageMs: number, leaseAgeMs?: number): Promise<string> {
  const meta = { render: { seed: 7 } };
  const asset = await createImageAsset({ ownerId, kind: "entity", entityKind: "world", meta });
  await db()
    .update(images)
    .set({
      createdAt: new Date(now.getTime() - ageMs),
      ...(leaseAgeMs === undefined ? {} : { meta: { ...meta, [RENDER_LEASE_META_KEY]: now.getTime() - leaseAgeMs } }),
    })
    .where(eq(images.id, asset.id));
  return asset.id;
}

describe.skipIf(!ready)("asset registry protocol", () => {
  it("stores exact clone bytes, shares quota admission with normal installs, and cleans refused stages", async () => {
    const previousLimit = process.env.LIMIT_STORAGE_BYTES;
    const source = await createImageAsset({
      ownerId: userId,
      kind: "avatar",
      entityKind: "character",
      entityId: "quota-clone-source",
    });
    const sourceReady = await saveImageBuffer(source.id, await testPngBuffer(800, 1200));
    if (sourceReady?.status !== "ready") throw new Error("the clone source image did not store");
    const destinationOwner = await sweepOwner("images-int-clone-exact");
    const buffer = await testPngBuffer(800, 1200);
    process.env.LIMIT_STORAGE_BYTES = String(sourceReady.bytes);
    try {
      const exactCloneMap = await cloneEntityImages(
        "character", "quota-clone-source", userId, "quota-clone-exact-target", destinationOwner,
      );
      const exactCloneId = exactCloneMap.get(source.id);
      if (exactCloneId === undefined) throw new Error("the exact-byte clone was refused despite empty quota");
      const exactClone = await db().select().from(images).where(eq(images.id, exactCloneId));
      if (exactClone[0] === undefined) throw new Error("the admitted clone row is missing");
      expect(exactClone[0].bytes).toBe(sourceReady.bytes);
      const [sourceBytes, clonedBytes] = await Promise.all([readImageBytes(sourceReady), readImageBytes(exactClone[0])]);
      expect(sourceBytes).not.toBeNull();
      expect(clonedBytes).not.toBeNull();
      expect(clonedBytes).toEqual(sourceBytes);
      expect((await checkStorageQuota(destinationOwner)).used).toBe(sourceReady.bytes);

      // This owner is exactly full. The physical copy is staged then refused,
      // leaving the admitted canonical image as the only file.
      expect(await cloneEntityImages(
        "character", "quota-clone-source", userId, "quota-clone-refused-target", destinationOwner,
      )).toEqual(new Map());
      const exactFiles = await fs.readdir(path.join(dataRoot(), "images", destinationOwner));
      expect(exactFiles.filter((name) => name.endsWith(".webp"))).toHaveLength(1);
      expect(exactFiles.some((name) => name.endsWith(".pending.webp"))).toBe(false);

      const raceOwner = await sweepOwner("images-int-clone-race");
      const ordinary = await createImageAsset({
        ownerId: raceOwner,
        kind: "avatar",
        entityKind: "character",
        entityId: "quota-normal-install",
      });
      const [cloneMap, ordinarySave] = await Promise.all([
        cloneEntityImages("character", "quota-clone-source", userId, "quota-clone-race-target", raceOwner),
        saveImageBuffer(ordinary.id, buffer),
      ]);

      const destinationRows = await db().select().from(images).where(eq(images.ownerId, raceOwner));
      const readyRows = destinationRows.filter((row) => row.status === "ready");
      expect(readyRows).toHaveLength(1);
      expect(readyRows[0]?.bytes).toBe(sourceReady.bytes);
      expect(destinationRows.reduce((total, row) => total + row.bytes, 0)).toBe(sourceReady.bytes);
      expect([cloneMap.has(source.id), ordinarySave?.status === "ready"].filter(Boolean)).toHaveLength(1);

      // Whichever writer wins, another clone has no headroom and must not leave
      // its attempt-unique stage behind.
      expect(await cloneEntityImages(
        "character", "quota-clone-source", userId, "quota-clone-race-refused-target", raceOwner,
      )).toEqual(new Map());
      const afterRefusal = await fs.readdir(path.join(dataRoot(), "images", raceOwner));
      expect(afterRefusal.filter((name) => name.endsWith(".webp"))).toHaveLength(1);
      expect(afterRefusal.some((name) => name.endsWith(".pending.webp"))).toBe(false);
    } finally {
      if (previousLimit === undefined) delete process.env.LIMIT_STORAGE_BYTES;
      else process.env.LIMIT_STORAGE_BYTES = previousLimit;
    }
  });

  it("charges replacements by byte delta and permits hidden installs beyond visible quota", async () => {
    const previousLimit = process.env.LIMIT_STORAGE_BYTES;
    const ownerId = await sweepOwner("images-int-storage-delta");
    const buffer = await testPngBuffer(800, 1200);
    const visible = await createImageAsset({ ownerId, kind: "avatar" });
    const initial = await saveImageBuffer(visible.id, buffer);
    if (initial?.status !== "ready") throw new Error("the visible quota fixture did not store");
    process.env.LIMIT_STORAGE_BYTES = String(initial.bytes);
    try {
      expect((await saveImageBuffer(visible.id, buffer))?.status).toBe("ready");
      const hidden = await createImageAsset({ ownerId, kind: "reference_view" });
      expect((await saveImageBuffer(hidden.id, buffer))?.status).toBe("ready");
      expect((await checkStorageQuota(ownerId)).used).toBe(initial.bytes);
    } finally {
      if (previousLimit === undefined) delete process.env.LIMIT_STORAGE_BYTES;
      else process.env.LIMIT_STORAGE_BYTES = previousLimit;
    }
  });

  it("serializes concurrent visible installs at the exact encoded-byte quota", async () => {
    const previousLimit = process.env.LIMIT_STORAGE_BYTES;
    const ownerId = await sweepOwner("images-int-quota-race");
    const buffer = await testPngBuffer(800, 1200);
    const probe = await stageWebp(path.join(dataRoot(), "images", ownerId, "probe.webp"), buffer);
    const exactBytes = probe.bytes;
    await discardStagedWebp(probe);
    process.env.LIMIT_STORAGE_BYTES = String(exactBytes);
    try {
      const first = await createImageAsset({ ownerId, kind: "avatar" });
      const second = await createImageAsset({ ownerId, kind: "avatar" });

      const results = await Promise.all([
        saveImageBuffer(first.id, buffer),
        saveImageBuffer(second.id, buffer),
      ]);

      expect(results.filter((row) => row?.status === "ready")).toHaveLength(1);
      expect(results.filter((row) => row?.status === "failed")).toHaveLength(1);
      const rows = await db().select().from(images).where(eq(images.ownerId, ownerId));
      expect(rows.reduce((total, row) => total + row.bytes, 0)).toBe(exactBytes);
    } finally {
      if (previousLimit === undefined) delete process.env.LIMIT_STORAGE_BYTES;
      else process.env.LIMIT_STORAGE_BYTES = previousLimit;
    }
  });

  it("creates a pending row, then writes the file and flips to ready", async () => {
    const asset = await createImageAsset({ ownerId: userId, kind: "entity", entityKind: "world", prompt: "p" });
    expect(asset.status).toBe("pending");
    expect(asset.path).toBe(`images/${userId}/${asset.id}.webp`);
    await expect(fs.access(absoluteImagePath(asset))).rejects.toThrow(); // row before file

    const saved = await saveImageBuffer(asset.id, monogramSvg("Proto"));
    expect(saved?.status).toBe("ready");
    expect(saved?.meta).toMatchObject({ width: 768, height: 1024 });
    await expect(fs.access(absoluteImagePath(asset))).resolves.toBeUndefined();
  });

  it("marks the row failed on unconvertible input instead of throwing", async () => {
    const asset = await createImageAsset({ ownerId: userId, kind: "entity", entityKind: "world" });
    const saved = await saveImageBuffer(asset.id, Buffer.from("not an image"));
    expect(saved?.status).toBe("failed");
    expect((saved?.meta as Record<string, unknown>).error).toBeTruthy();
  });

  it("failImage records the error on the row", async () => {
    const asset = await createImageAsset({ ownerId: userId, kind: "entity", entityKind: "world" });
    const failed = await failImage(asset.id, "provider exploded");
    expect(failed?.status).toBe("failed");
    expect((failed?.meta as Record<string, unknown>).error).toBe("provider exploded");
  });

  // The purge helpers all run one caller-built predicate for both the select and
  // the delete, so what a call site guards on is exactly what it removes. These
  // assert the guard from the outside: a wrong-kind row in the same request must
  // survive with its file, and the count/boolean each form returns must describe
  // what actually went.
  it("the kind guard scopes a delete to the allowed class, files and all", async () => {
    const scene = await createImageAsset({ ownerId: userId, kind: "scene" });
    const look = await createImageAsset({ ownerId: userId, kind: "chat_look" });
    await saveImageBuffer(scene.id, monogramSvg("Scene"));
    await saveImageBuffer(look.id, monogramSvg("Look"));

    // The Gallery's allowed-kinds restriction: the chat_look id rides along in
    // the same request and is silently skipped, never deleted.
    expect(await deleteOwnedImages([scene.id, look.id], userId, { kinds: GALLERY_IMAGE_KINDS })).toBe(1);
    await expect(fs.access(absoluteImagePath(scene))).rejects.toThrow();
    await expect(fs.access(absoluteImagePath(look))).resolves.toBeUndefined();
    const survivors = await db()
      .select({ id: images.id })
      .from(images)
      .where(inArray(images.id, [scene.id, look.id]));
    expect(survivors.map((r) => r.id)).toEqual([look.id]);

    // Single form: false for a guarded-out row, true for the one delete that
    // lands, false again once it is gone.
    expect(await deleteOwnedImage(look.id, userId, { kinds: GALLERY_IMAGE_KINDS })).toBe(false);
    expect(await deleteOwnedImage(look.id, userId, { kind: "chat_look" })).toBe(true);
    expect(await deleteOwnedImage(look.id, userId, { kind: "chat_look" })).toBe(false);
    await expect(fs.access(absoluteImagePath(look))).rejects.toThrow();
  });

  it("sweepOrphans reconciles both directions and never throws", async () => {
    const old = new Date(Date.now() - 20 * 60_000);

    // orphan file (no row) + stale pending temp, both past the grace period
    const dir = path.join(dataRoot(), "images", userId);
    await fs.mkdir(dir, { recursive: true });
    const orphan = path.join(dir, "orphan.webp");
    const stalePending = path.join(dir, "ghost.pending.webp");
    await fs.writeFile(orphan, "x");
    await fs.writeFile(stalePending, "x");
    await fs.utimes(orphan, old, old);
    await fs.utimes(stalePending, old, old);

    // ready row whose file vanished
    const lost = await createImageAsset({ ownerId: userId, kind: "entity", entityKind: "world" });
    await db().update(images).set({ status: "ready" }).where(eq(images.id, lost.id));

    // stale pending row that never got a file — unleased, as a direct
    // `createImageAsset` caller leaves it, so past the 2 h fallback grace
    const stale = await createImageAsset({ ownerId: userId, kind: "entity", entityKind: "world" });
    await db()
      .update(images)
      .set({ createdAt: new Date(Date.now() - 3 * 60 * MINUTE) })
      .where(eq(images.id, stale.id));

    // a row that failed over a day ago — retention's target, and the proof the
    // third pass is actually wired into the sweep rather than merely written
    const longFailed = await createImageAsset({ ownerId: userId, kind: "entity", entityKind: "world" });
    await db()
      .update(images)
      .set({ status: "failed", meta: { failedAt: new Date(Date.now() - 25 * 60 * 60_000).toISOString() } })
      .where(eq(images.id, longFailed.id));

    const result = await sweepOrphans({ ownerId: userId });
    expect(result.errors).toEqual([]);
    expect(result.orphanFilesRemoved).toBeGreaterThanOrEqual(1);
    expect(result.stalePendingFilesRemoved).toBeGreaterThanOrEqual(1);
    expect(result.rowsMarkedFailed).toBeGreaterThanOrEqual(2);
    expect(result.failedRowsRetired).toBe(1);
    await expect(fs.access(orphan)).rejects.toThrow();
    await expect(fs.access(stalePending)).rejects.toThrow();

    const [lostRow] = await db().select().from(images).where(eq(images.id, lost.id)).limit(1);
    const [staleRow] = await db().select().from(images).where(eq(images.id, stale.id)).limit(1);
    const [retired] = await db().select().from(images).where(eq(images.id, longFailed.id)).limit(1);
    // Load-bearing: both rows were marked failed by THIS pass, so retention
    // running last must leave them — a failure is feedback for a day first.
    expect(lostRow?.status).toBe("failed");
    expect(staleRow?.status).toBe("failed");
    expect(retired).toBeUndefined();

    // idempotent: a second run finds nothing new
    const again = await sweepOrphans({ ownerId: userId });
    expect(again.orphanFilesRemoved).toBe(0);
    expect(again.rowsMarkedFailed).toBe(0);
  });

  /**
   * PROTECTS (#686): retention plans its retirements from a read, then purges
   * by id. A failed row an in-place recovery claims in between
   * (`failed → pending`, `image-output-recovery.ts`) is a live render again:
   * the unguarded purge deleted it mid-recovery and unlinked the file the
   * recovery was writing, so a paid output was lost a second time. The claim
   * here lands after the plan and before the purge, which is that window.
   */
  it("an expired failed row claimed as pending before the purge survives with its file", async () => {
    const ownerId = await sweepOwner("images-int-retire-claimed");
    const now = new Date();
    const expiredFailure = (failedAt: Date) => ({ error: "provider exploded", failedAt: failedAt.toISOString() });
    const claimed = await createImageAsset({ ownerId, kind: "entity", entityKind: "world" });
    const expired = await createImageAsset({ ownerId, kind: "entity", entityKind: "world" });
    await db()
      .update(images)
      .set({ status: "failed", meta: expiredFailure(new Date(now.getTime() - 25 * 60 * MINUTE)) })
      .where(inArray(images.id, [claimed.id, expired.id]));

    // Retention reads both as expired failures...
    const failed = await db()
      .select({ id: images.id, meta: images.meta, createdAt: images.createdAt })
      .from(images)
      .where(and(eq(images.ownerId, ownerId), eq(images.status, "failed")));
    const plan = planFailedImageRetirement(failed, failed.length, now);
    expect([...plan.ids].sort()).toEqual([claimed.id, expired.id].sort());

    // ...then a recovery claims one and writes its bytes before the purge runs.
    await db().update(images).set({ status: "pending" }).where(eq(images.id, claimed.id));
    await writeWebpAtomic(absoluteImagePath(claimed), await testPngBuffer());

    expect(await purgeRetiredFailedRows(plan.ids, ownerId)).toEqual([expired.id]);

    expect((await imageRow(claimed.id))?.status).toBe("pending");
    await expect(fs.access(absoluteImagePath(claimed))).resolves.toBeUndefined();
    expect(await imageRow(expired.id)).toBeUndefined();
  });

  // #674: a render can legitimately run far past ten minutes (a Civitai queue
  // wait, every rung of a scene chain), so a leased row is judged by its lease
  // alone, and only an unleased one by its age.
  it("sweepOrphans fails a pending row once its render lease goes quiet, or after 2 h when it has none", async () => {
    const ownerId = await sweepOwner("images-int-lease");
    const now = new Date();
    const running = await pendingRowAt(ownerId, now, 40 * MINUTE, 30_000);
    const silent = await pendingRowAt(ownerId, now, 40 * MINUTE, 20 * MINUTE);
    const unleasedHour = await pendingRowAt(ownerId, now, 60 * MINUTE);
    const unleasedOld = await pendingRowAt(ownerId, now, 3 * 60 * MINUTE);
    // A lease that is not a JSON number reads as no lease — the 2 h rule — and
    // never fails the one statement that judges every row beside it.
    const malformedHour = await pendingRowAt(ownerId, now, 60 * MINUTE);
    const malformedOld = await pendingRowAt(ownerId, now, 3 * 60 * MINUTE);
    await db()
      .update(images)
      .set({ meta: { render: { seed: 7 }, [RENDER_LEASE_META_KEY]: "x" } })
      .where(inArray(images.id, [malformedHour, malformedOld]));

    const result = await sweepOrphans({ ownerId, now });

    expect(result.errors).toEqual([]);
    expect(result.rowsMarkedFailed).toBe(3);
    expect((await imageRow(running))?.status).toBe("pending");
    expect((await imageRow(unleasedHour))?.status).toBe("pending");
    expect((await imageRow(malformedHour))?.status).toBe("pending");
    for (const id of [silent, unleasedOld, malformedOld]) {
      const row = await imageRow(id);
      expect(row?.status).toBe("failed");
      // The same stamp failImage writes — retention's clock is the sweep's own now.
      expect(row?.meta).toEqual({
        render: { seed: 7 },
        error: "stale pending row reclaimed by image_sweep",
        failedAt: now.toISOString(),
      });
    }
  });

  it("the pending reclaim leaves alone a row a save or a heartbeat already settled", async () => {
    // Every row below reads as dead to anyone who looked a moment ago — reserved
    // 40 min back, lease silent for 20. This pins the predicate against the
    // committed row, not an interleaving: atomicity is structural, because the
    // reclaim is one guarded UPDATE that Postgres re-checks on the row it writes.
    const ownerId = await sweepOwner("images-int-reclaim");
    const now = new Date();
    const landed = await pendingRowAt(ownerId, now, 40 * MINUTE, 20 * MINUTE);
    const beating = await pendingRowAt(ownerId, now, 40 * MINUTE, 20 * MINUTE);
    const dead = await pendingRowAt(ownerId, now, 40 * MINUTE, 20 * MINUTE);
    // A row that is already `ready` is never a pending reclaim's to touch,
    // whatever its age or a stale lease left behind say.
    const readyOld = await pendingRowAt(ownerId, now, 3 * 60 * MINUTE, 20 * MINUTE);
    await db().update(images).set({ status: "ready" }).where(eq(images.id, readyOld));

    expect((await saveImageBuffer(landed, monogramSvg("Landed")))?.status).toBe("ready");
    expect(await refreshRenderLease(beating, now.getTime())).toBe(true);

    expect(await reclaimStalePendingRows(now, ownerId)).toEqual([dead]);
    const landedRow = await imageRow(landed);
    expect(landedRow?.status).toBe("ready");
    expect(imageMeta(landedRow?.meta)).not.toHaveProperty("error");
    expect((await imageRow(beating))?.status).toBe("pending");
    expect((await imageRow(readyOld))?.status).toBe("ready");
    expect((await imageRow(dead))?.status).toBe("failed");
  });

  it("the render-lease heartbeat merges one key in SQL and never touches a row that left pending", async () => {
    const ownerId = await sweepOwner("images-int-heartbeat");
    const meta = { render: { seed: 3 }, lookKey: "abc" };

    const saving = await createImageAsset({ ownerId, kind: "entity", entityKind: "world", meta });
    expect(await refreshRenderLease(saving.id, 1_000)).toBe(true);
    expect(await refreshRenderLease(saving.id, 2_000)).toBe(true);
    expect((await imageRow(saving.id))?.meta).toEqual({ ...meta, [RENDER_LEASE_META_KEY]: 2_000 });
    // Saving retires the lease, and a beat arriving after the save is refused.
    const saved = await saveImageBuffer(saving.id, monogramSvg("Leased"));
    expect(saved?.status).toBe("ready");
    expect(imageMeta(saved?.meta)).toMatchObject(meta);
    expect(imageMeta(saved?.meta)).not.toHaveProperty(RENDER_LEASE_META_KEY);
    expect(await refreshRenderLease(saving.id, 3_000)).toBe(false);
    expect(imageMeta((await imageRow(saving.id))?.meta)).not.toHaveProperty(RENDER_LEASE_META_KEY);

    // Failing retires it the same way.
    const failing = await createImageAsset({ ownerId, kind: "entity", entityKind: "world", meta });
    expect(await refreshRenderLease(failing.id, 1_000)).toBe(true);
    const failed = await failImage(failing.id, "provider exploded");
    expect(failed?.meta).toMatchObject({ ...meta, error: "provider exploded" });
    expect(imageMeta(failed?.meta)).not.toHaveProperty(RENDER_LEASE_META_KEY);
    expect(await refreshRenderLease(failing.id, 2_000)).toBe(false);
  });

  it("a render that lands on a row the sweep failed comes back ready and clean, with a diagnostic", async () => {
    // The paid image is real, so the row is resurrected — deliberately and
    // visibly, never as a `ready` row still reading "reclaimed by image_sweep".
    const ownerId = await sweepOwner("images-int-late");
    const now = new Date();
    const id = await pendingRowAt(ownerId, now, 40 * MINUTE, 20 * MINUTE);
    expect((await sweepOrphans({ ownerId, now })).rowsMarkedFailed).toBe(1);
    expect((await imageRow(id))?.status).toBe("failed");
    const sink = new DiagnosticCollector();

    const saved = await saveImageBuffer(id, monogramSvg("Late"), sink);

    expect(saved?.status).toBe("ready");
    const meta = imageMeta(saved?.meta);
    expect(meta).toMatchObject({ render: { seed: 7 }, width: 768, height: 1024 });
    expect(meta).not.toHaveProperty("error");
    expect(meta).not.toHaveProperty("failedAt");
    expect(meta).not.toHaveProperty(RENDER_LEASE_META_KEY);
    const late = sink.items.filter((d) => d.code === "images.save_late_landing");
    expect(late).toHaveLength(1);
    expect(late[0]?.severity).toBe("warn");
    expect(late[0]?.context).toMatchObject({
      imageId: id,
      clearedError: "stale pending row reclaimed by image_sweep",
      failedAt: now.toISOString(),
    });
  });

  it("skips the file side entirely when the rows are empty but files exist", async () => {
    // The DB and the volume disagreeing (a fresh/branched database, a mis-set
    // DATABASE_URL) must never read as "every file is an orphan" — that would wipe
    // the volume unrecoverably, and the sweep now runs on a schedule.
    const old = new Date(Date.now() - 20 * 60_000);
    const emptyOwner = `${userId}-no-rows`;
    const dir = path.join(dataRoot(), "images", emptyOwner);
    await fs.mkdir(dir, { recursive: true });
    const survivor = path.join(dir, "keep-me.webp");
    await fs.writeFile(survivor, "x");
    await fs.utimes(survivor, old, old);

    const result = await sweepOrphans({ ownerId: emptyOwner });
    expect(result.rowsScanned).toBe(0);
    expect(result.orphanFilesRemoved).toBe(0);
    await expect(fs.access(survivor)).resolves.toBeUndefined();
    await fs.rm(dir, { recursive: true, force: true });
  });
});

describe.skipIf(!ready)("demo-mode pipelines (AI_FAKE=1)", () => {
  it("generateAvatar produces a ready monogram and promotes it to the character", async () => {
    const [character] = await db()
      .insert(characters)
      .values({ ownerId: userId, name: "Mira Vale", profile: { bio: "Cartographer." } })
      .returning();
    if (!character) throw new Error("failed to create character");

    const { imageId } = await generateAvatar({ characterId: character.id, userId });
    const [row] = await db().select().from(images).where(eq(images.id, imageId)).limit(1);
    expect(row?.status).toBe("ready");
    expect(row?.kind).toBe("avatar");
    expect((row?.meta as Record<string, unknown>).demo).toBe(true);
    const [updated] = await db().select().from(characters).where(eq(characters.id, character.id)).limit(1);
    expect(updated?.avatarImageId).toBe(imageId);

    // variant against the demo avatar, then promotion
    const variantId = await generateVariant({
      characterId: character.id,
      userId,
      kind: "pose",
      instruction: "leaning on a railing",
    });
    const [variant] = await db().select().from(images).where(eq(images.id, variantId)).limit(1);
    expect(variant?.status).toBe("ready");
    expect(variant?.kind).toBe("portrait_variant");

    const promoted = await promoteVariant(character.id, variantId, userId);
    expect(promoted.ok).toBe(true);
    const [after] = await db().select().from(characters).where(eq(characters.id, character.id)).limit(1);
    expect(after?.avatarImageId).toBe(variantId);

    // Cross-owner rejection has its own suite (variants.int.test.ts); this is
    // just the unknown-character miss.
    const denied = await promoteVariant("someone-else", variantId, userId);
    expect(denied.ok).toBe(false);
  });

  it("generateAvatar for a missing character returns a failed image id, never throws", async () => {
    const { imageId } = await generateAvatar({ characterId: "missing-character", userId });
    const [row] = await db().select().from(images).where(eq(images.id, imageId)).limit(1);
    expect(row?.status).toBe("failed");
  });

  it("uploadAvatar crops a user image to 768×1024, saves it, and promotes it to the avatar", async () => {
    const [character] = await db()
      .insert(characters)
      .values({ ownerId: userId, name: "Upload Sub", profile: { bio: "Has a real photo." } })
      .returning();
    if (!character) throw new Error("failed to create character");

    // A 1200×800 landscape source — cover-resize must crop it to the 3:4 portrait.
    const dataUrl = await testPngDataUrl(1200, 800);

    const result = await uploadAvatar({ characterId: character.id, userId, dataUrl });
    expect(result.ok).toBe(true);
    if (!result.ok) return;

    const [row] = await db().select().from(images).where(eq(images.id, result.avatarImageId)).limit(1);
    expect(row?.status).toBe("ready");
    expect(row?.kind).toBe("avatar");
    expect(row?.meta).toMatchObject({ source: "upload", width: 768, height: 1024 });
    await expect(fs.access(absoluteImagePath(row ?? { path: "missing" }))).resolves.toBeUndefined();

    const [updated] = await db().select().from(characters).where(eq(characters.id, character.id)).limit(1);
    expect(updated?.avatarImageId).toBe(result.avatarImageId);
  });

  it("uploadAvatar rejects a non-image payload without writing a row", async () => {
    const before = await db().select({ id: images.id }).from(images).where(eq(images.ownerId, userId));
    const result = await uploadAvatar({ characterId: "anything", userId, dataUrl: "not a data url" });
    expect(result.ok).toBe(false);
    const after = await db().select({ id: images.id }).from(images).where(eq(images.ownerId, userId));
    expect(after.length).toBe(before.length); // bailed before creating an asset
  });

  it("generateEntityImage sends an owned item render, installs the file, and reclaims the prior asset on regeneration", async () => {
    const [item] = await db()
      .insert(items)
      .values({ ownerId: userId, kind: "object", name: "Brass Compass", description: "a worn navigator's compass" })
      .returning();
    if (!item) throw new Error("failed to create item");

    const runModel = vi.fn<ReturnType<typeof replicateClient>["runRegistryImageModel"]>();
    const client = replicateClient();
    runModel.mockResolvedValue({ ok: true, image: await testPngBuffer(64, 64), predictionId: "item-prediction", sentReferenceCount: 0 });
    const input = { entityKind: "item", entityId: item.id, userId } as const;
    const generate = async () => {
      vi.mocked(isDemoMode).mockReturnValueOnce(false);
      vi.mocked(replicateClient).mockReturnValueOnce({ ...client, runRegistryImageModel: runModel });
      return generateEntityImage(input);
    };

    const firstId = await generate();
    const [first] = await db().select().from(images).where(eq(images.id, firstId)).limit(1);
    expect(first).toMatchObject({ ownerId: userId, status: "ready", kind: "entity", entityKind: "item" });
    if (!first) throw new Error("missing generated item asset");
    expect(await readImageBytes(first)).toBeInstanceOf(Buffer);
    expect(imageMeta(first.meta).render).toMatchObject({ predictionId: "item-prediction", sentReferenceRoles: [] });
    expect(runModel).toHaveBeenCalledTimes(1);
    const [endpoint, request] = runModel.mock.calls[0] ?? [];
    expect(endpoint?.slug).toBe("qwen/qwen-image-2512");
    expect(request).toMatchObject({ references: [], prompt: expect.stringMatching(/brass compass/i) });
    expect(request).not.toHaveProperty("executionPolicy");
    const [afterFirst] = await db().select().from(items).where(eq(items.id, item.id)).limit(1);
    expect(afterFirst?.imageId).toBe(firstId);

    const otherOwner = await sweepOwner("item-render-other");
    const unrelated = await createImageAsset({ ownerId: otherOwner, kind: "entity", entityKind: "item", entityId: item.id });
    await saveImageBuffer(unrelated.id, await testPngBuffer(64, 64));
    const callsBeforeRefusal = vi.mocked(replicateClient).mock.calls.length;
    vi.mocked(isDemoMode).mockReturnValueOnce(false);
    const foreignId = await generateEntityImage({ ...input, userId: otherOwner });
    expect(await imageRow(foreignId)).toMatchObject({ ownerId: otherOwner, status: "failed", prompt: "" });
    expect(vi.mocked(replicateClient)).toHaveBeenCalledTimes(callsBeforeRefusal);

    // Regenerate: the new image becomes canonical; the old row+file are reclaimed.
    const secondId = await generate();
    expect(secondId).not.toBe(firstId);
    const [afterSecond] = await db().select().from(items).where(eq(items.id, item.id)).limit(1);
    expect(afterSecond?.imageId).toBe(secondId);
    expect(await imageRow(unrelated.id)).toMatchObject({ ownerId: otherOwner, status: "ready" });
    const remaining = await db()
      .select({ id: images.id })
      .from(images)
      .where(and(eq(images.ownerId, userId), eq(images.entityKind, "item"), eq(images.entityId, item.id)));
    expect(remaining.map((r) => r.id)).toEqual([secondId]); // single image per owned entity
    expect(await imageRow(foreignId)).toMatchObject({ ownerId: otherOwner, status: "failed" });
    expect(await readImageBytes(first)).toBeNull();
    expect(runModel).toHaveBeenCalledTimes(2);
  });

  it.each(["individual", "bulk"] as const)("does not let an older %s text render replace an explicitly published photo", async (entry) => {
    const [item] = await db().insert(items).values({ ownerId: userId, kind: "clothing", name: "Gold coat" }).returning();
    if (!item) throw new Error("failed to create item");
    const owner = { itemId: item.id, ownerId: userId };
    const source = await uploadItemReference({ ...owner, dataUrl: await testPngDataUrl(48, 64), expectedImageId: null });
    if (source.status !== "written" || !source.referenceImageId) throw new Error("failed to store source");
    const result = { ok: true, image: await testPngBuffer(64, 64), predictionId: "late-item", sentReferenceCount: 0 } as const;
    const gate = Promise.withResolvers<void>();
    const runModel = vi.fn<ReturnType<typeof replicateClient>["runRegistryImageModel"]>(async () => {
      await gate.promise;
      return result;
    });
    const client = replicateClient();
    vi.mocked(isDemoMode).mockReturnValueOnce(false);
    vi.mocked(replicateClient).mockReturnValueOnce({ ...client, runRegistryImageModel: runModel });
    const rendering = entry === "bulk"
      ? generateEntityImagesBatch("item", [item.id], userId)
      : generateEntityImage({ entityKind: "item", entityId: item.id, userId, expectedItemImageId: null });
    try {
      await vi.waitFor(() => expect(runModel).toHaveBeenCalledTimes(1));
      expect(runModel.mock.calls[0]?.[1]).toMatchObject({ references: [] });
      const published = await publishItemReferenceImage({
        ...owner, expectedItemImageId: null, expectedReferenceImageId: source.referenceImageId,
      });
      if (published.status !== "published") throw new Error("failed to publish source");
      gate.resolve();
      await rendering;
      const [after] = await db().select({ imageId: items.imageId }).from(items).where(eq(items.id, item.id));
      expect(after?.imageId).toBe(published.imageId);
      expect(await imageRow(published.imageId)).toMatchObject({ status: "ready", sourceImageId: null });
      expect(await generateEntityImagesBatch("item", [item.id], userId)).toBe(0);
    } finally {
      gate.resolve();
      await rendering.catch(() => undefined);
    }
  });

  it("generateEntityImage paints a location establishing image and sets imageId", async () => {
    const [loc] = await db()
      .insert(locations)
      .values({ ownerId: userId, name: "Tidal Flats", description: "a windswept salt marsh", scale: "expanse" })
      .returning();
    if (!loc) throw new Error("failed to create location");
    const imageId = await generateEntityImage({ entityKind: "location", entityId: loc.id, userId });
    const [img] = await db().select().from(images).where(eq(images.id, imageId)).limit(1);
    expect(img?.status).toBe("ready");
    expect(img?.entityKind).toBe("location");
    expect(imageMeta(img?.meta).demo).toBe(true);
    const [row] = await db().select().from(locations).where(eq(locations.id, loc.id)).limit(1);
    expect(row?.imageId).toBe(imageId);
  });

  it("chat place saves a ready asset and returns null on a failed provider call", async () => {
    const [chat] = await db().insert(characterChats).values({ ownerId: userId, sceneMemory: { places: [
      { name: "The study", sketch: "A walnut desk beside a window." },
      { name: "The kitchen", sketch: "A tiled wall behind the counter." },
    ] } }).returning({ id: characterChats.id });
    if (!chat) throw new Error("missing chat fixture");
    const sink = new DiagnosticCollector();
    const runModel = vi.fn<ReturnType<typeof replicateClient>["runRegistryImageModel"]>()
      .mockResolvedValueOnce({ ok: true, image: await testPngBuffer(96, 64), predictionId: "place-prediction" })
      .mockResolvedValueOnce({ ok: false, error: "place provider failed", predictionId: "place-failure" });
    const client = { ...replicateClient(), runRegistryImageModel: runModel };
    const place = { chatId: chat.id, ownerId: userId, placeName: "The study", sketch: "A walnut desk beside a window.", sketchGeneration: null, sink };
    const renderPlace = async (intent = place) => {
      vi.mocked(isDemoMode).mockReturnValueOnce(false);
      vi.mocked(hasImageProviderForModel).mockReturnValueOnce(true);
      vi.mocked(replicateClient).mockReturnValueOnce(client);
      return renderChatPlaceImage(intent);
    };

    const imageId = await renderPlace();
    if (!imageId) throw new Error("chat place did not return a ready image");
    const readyRow = await imageRow(imageId);
    expect(readyRow).toMatchObject({ ownerId: userId, chatId: chat.id, kind: "chat_place", status: "ready" });
    if (!readyRow) throw new Error("missing chat place image");
    expect(await readImageBytes(readyRow)).toBeInstanceOf(Buffer);
    expect(imageMeta(readyRow.meta).render).toMatchObject({ predictionId: "place-prediction", sentReferenceRoles: [] });
    const [endpoint, request] = runModel.mock.calls[0] ?? [];
    expect(endpoint?.slug).toBe("qwen/qwen-image-2512");
    expect(request).toMatchObject({ references: [], prompt: expect.stringContaining(place.sketch) });

    await expect(renderPlace({ ...place, placeName: "The kitchen", sketch: "A tiled wall behind the counter." })).resolves.toBeNull();
    expect(runModel).toHaveBeenCalledTimes(2);
    expect(sink.items.map(({ code }) => code)).toContain("images.chat_place.failed");
    const [failed] = await db().select().from(images)
      .where(and(eq(images.chatId, chat.id), eq(images.kind, "chat_place"), eq(images.status, "failed")));
    expect(failed?.ownerId).toBe(userId);
    expect(imageMeta(failed?.meta)).toMatchObject({ error: "place provider failed", render: { predictionId: "place-failure" } });
  });

  it("generateAvatarsBatch fills avatars for the given characters (new-world backfill)", async () => {
    const made = await db()
      .insert(characters)
      .values([
        { ownerId: userId, name: "Batch One", profile: { bio: "first" } },
        { ownerId: userId, name: "Batch Two", profile: { bio: "second" } },
      ])
      .returning();
    const ids = made.map((m) => m.id);
    const count = await generateAvatarsBatch(ids, userId);
    expect(count).toBe(ids.length);
    const rows = await db()
      .select({ id: characters.id, avatarImageId: characters.avatarImageId })
      .from(characters)
      .where(inArray(characters.id, ids));
    expect(rows.every((r) => r.avatarImageId)).toBe(true);
  });

  it("generateEntityImagesBatch fills only the entities missing an image", async () => {
    const made = await db()
      .insert(items)
      .values([
        { ownerId: userId, kind: "object", name: "Already Pictured", imageId: "img-placeholder" },
        { ownerId: userId, kind: "object", name: "Needs One" },
        { ownerId: userId, kind: "clothing", name: "Needs Two" },
      ])
      .returning();
    const pictured = made.find((m) => m.name === "Already Pictured");

    const missing = await missingEntityImageIds("item", userId);
    expect(missing).not.toContain(pictured?.id); // entities with an image are skipped
    const needy = made.filter((m) => m.name !== "Already Pictured").map((m) => m.id);
    for (const id of needy) expect(missing).toContain(id);

    const count = await generateEntityImagesBatch("item", needy, userId);
    expect(count).toBe(needy.length);
    const stillMissing = await missingEntityImageIds("item", userId);
    for (const id of needy) expect(stillMissing).not.toContain(id); // all filled now
    // the pre-pictured item keeps its original image, untouched
    const [after] = await db().select().from(items).where(eq(items.id, pictured?.id ?? "")).limit(1);
    expect(after?.imageId).toBe("img-placeholder");
  });
});

/**
 * Admit the real task profiles and run the lane out of demo mode. Test setup
 * removes the provider tokens, so the transport still returns its own missing
 * credential error without a network call. This also lets the variant reach
 * its identity-pack checks before transport.
 */
async function outsideDemoMode<T>(run: () => Promise<T>): Promise<T> {
  const fake = process.env.AI_FAKE;
  const openrouter = process.env.OPENROUTER_API_KEY;
  delete process.env.AI_FAKE;
  process.env.OPENROUTER_API_KEY = "int-test-never-called";
  vi.mocked(hasImageProviderForModel).mockReturnValue(true);
  try {
    return await run();
  } finally {
    vi.mocked(hasImageProviderForModel).mockReset();
    if (fake === undefined) delete process.env.AI_FAKE;
    else process.env.AI_FAKE = fake;
    if (openrouter === undefined) delete process.env.OPENROUTER_API_KEY;
    else process.env.OPENROUTER_API_KEY = openrouter;
  }
}

async function seedCharacter(name: string, profile?: CharacterProfile): Promise<string> {
  const [row] = await db()
    .insert(characters)
    .values({ ownerId: userId, name, ...(profile === undefined ? {} : { profile }) })
    .returning({ id: characters.id });
  if (!row) throw new Error("failed to create character");
  return row.id;
}

/**
 * Every reference-free-required core attribute the avatar/variant digest join
 * demands before it will compile a program (`character-adapter.ts`'s gap-1 age
 * anchor plus the `referenceFreeRequired` appearance walk): apparent age,
 * gender, hair color and length, face shape, build frame and weight, eyes and
 * skin tone. Values copied from `laneProbeProfile` (`test-support/image-lane-probe.ts`),
 * which is proven to compile through these exact lanes — this profile omits
 * only that fixture's succubus-specific morphology, which a default-species
 * character never requires.
 */
function completeAppearanceProfile(overrides: Partial<CharacterProfile> = {}): CharacterProfile {
  return makeProfile({
    attributes: [
      attr("identity.apparent_age", "late_twenties"),
      attr("identity.gender", "female"),
      attr("skin.tone", "brown"),
      attr("hair.color", "platinum"),
      attr("hair.length", "shoulder_length"),
      attr("eyes.color", "blue"),
      attr("face.shape", "oval"),
      attr("build.frame", "sturdy"),
      attr("build.weight_presentation", "soft"),
    ],
    ...overrides,
  });
}

/**
 * An accepted canonical portrait for `characterId`: a real, decodable,
 * portrait-shaped (3:4) PNG well past the identity pack's heuristic-crop size
 * floor, stored and pointed at by both `avatarImageId` and
 * `acceptedAvatarImageId` — the state `acceptPortrait` leaves behind, written
 * directly the way `identity-pack-lifecycle.int.test.ts`'s `seedSubject` does,
 * since accepting through the route would only queue async pack preparation.
 * With no scripted face detector, `ensureIdentityPack` falls back to the
 * deterministic `heuristic_v1` crop, which is enough for the `canonical_only`
 * strategy the seeded `variant`-task profile declares (`canonical_identity`
 * never runs the face-crop policy gate or refuses on face size — only warns).
 */
async function seedAcceptedPortrait(characterId: string): Promise<void> {
  const portrait = await createImageAsset({
    ownerId: userId,
    kind: "avatar",
    entityKind: "character",
    entityId: characterId,
    prompt: "portrait",
  });
  const saved = await saveImageBuffer(portrait.id, await testPngBuffer(384, 512));
  if (saved?.status !== "ready") throw new Error("failed to store the accepted portrait");
  await db()
    .update(characters)
    .set({ avatarImageId: saved.id, acceptedAvatarImageId: saved.id, acceptedAt: new Date() })
    .where(eq(characters.id, characterId));
}

/**
 * A provider transport's refusal when its credential is absent, naming the
 * environment variable an operator has to set.
 */
const MISSING_PROVIDER_CREDENTIAL = /\b[A-Z][A-Z0-9]*_(?:API_TOKEN|API_KEY) not configured\b/;

async function imageRow(imageId: string): Promise<ImageRow | undefined> {
  const [row] = await db().select().from(images).where(eq(images.id, imageId)).limit(1);
  return row;
}

/**
 * The ruled normalization (2026-07-30): a generation failure records a warn
 * diagnostic in EVERY lane, not
 * just the entity one. Both cases assert the fallback AND the code
 * (docs/resilience.md §8) — a failed row is only half the contract.
 */
describe.skipIf(!ready)("generation-failure degradation", () => {
  it("a failed avatar generation fails the row AND records images.avatar.generate_failed", async () => {
    // A bare name alone no longer reaches the provider: the character-adapter
    // join (#375) refuses the program BEFORE provider spend when a required
    // fact (apparent age, or any reference-free-required appearance attribute)
    // never reached the digest. A complete sheet is required to prove THIS
    // case's claim — that a missing PROVIDER credential fails the row.
    const characterId = await seedCharacter("Diagnostic Subject", completeAppearanceProfile());
    const sink = new DiagnosticCollector();

    const { imageId } = await outsideDemoMode(() => generateAvatar({ characterId, userId, sink }));

    const row = await imageRow(imageId);
    expect(row?.status).toBe("failed");
    // Fal is retired, so the portrait default is Qwen 2512 through Replicate.
    // A missing Replicate token must fail this row instead of attempting Fal.
    expect((row?.meta as Record<string, unknown>).error).toBe("REPLICATE_API_TOKEN not configured");
    const recorded = sink.items.filter((d) => d.code === "images.avatar.generate_failed");
    expect(recorded).toHaveLength(1);
    expect(recorded[0]?.severity).toBe("warn");
    expect(recorded[0]?.context).toMatchObject({ characterId, imageId });
    // A failed attempt is never promoted — the character stays avatar-less.
    const [character] = await db().select().from(characters).where(eq(characters.id, characterId)).limit(1);
    expect(character?.avatarImageId).toBeNull();
  });

  it("a failed portrait-variant edit fails the row AND records images.variant.generate_failed", async () => {
    // Since identity packs became the unconditional identity source (#109),
    // the lane needs a PREPARED identity pack, not merely a ready avatar row:
    // an accepted canonical portrait `ensureIdentityPack` can derive from, so
    // the render reaches the provider instead of refusing on the pack's own
    // precondition (asserted separately by the next case, below).
    //
    // An adult `identity.apparent_age` (#663/#664's non-adult exposure seam,
    // `characterPromptNonAdultExposureRefusal`): this subject still has no
    // saved outfit, same as before that seam existed, but a profile with no
    // resolvable age now refuses the whole render before provider spend —
    // this case's claim is the PROVIDER failure, not the age gate, which the
    // seam's own suite (`character-prompt-program.test.ts`) owns.
    const characterId = await seedCharacter(
      "Variant Subject",
      makeProfile({ attributes: [attr("identity.apparent_age", "late_twenties")] }),
    );
    await seedAcceptedPortrait(characterId);
    const sink = new DiagnosticCollector();

    const imageId = await outsideDemoMode(() =>
      generateVariant({ characterId, userId, kind: "pose", instruction: "leaning on a railing", sink }),
    );

    const row = await imageRow(imageId);
    expect(row?.status).toBe("failed");
    expect((row?.meta as Record<string, unknown>).error).toMatch(MISSING_PROVIDER_CREDENTIAL);
    const recorded = sink.items.filter((d) => d.code === "images.variant.generate_failed");
    expect(recorded).toHaveLength(1);
    expect(recorded[0]?.severity).toBe("warn");
    expect(recorded[0]?.context).toMatchObject({ characterId, imageId });
  });

  it("a variant with no identity source fails the row with the pack's refusal — a precondition, not a failed generation", async () => {
    // Since identity packs became the unconditional identity source, a
    // character with no canonical portrait refuses the render with the pack's
    // own explanation and diagnostic — and it is still a PRECONDITION: no
    // `images.variant.generate_failed` fires, because no generation ran.
    const characterId = await seedCharacter("No Avatar Yet");
    const sink = new DiagnosticCollector();

    const imageId = await outsideDemoMode(() =>
      generateVariant({ characterId, userId, kind: "pose", instruction: "seated", sink }),
    );

    const row = await imageRow(imageId);
    expect(row?.status).toBe("failed");
    expect((row?.meta as Record<string, unknown>).error).toBe(
      "identity references unavailable (images.identity_pack.source_missing)",
    );
    expect(sink.items.map((d) => d.code)).toContain("images.identity_pack.profile_ineligible");
    expect(sink.items.map((d) => d.code)).not.toContain("images.variant.generate_failed");
  });
});

/**
 * **A paid output's ids reach its render's row before the download, and stay
 * on offer when the render never settles** (#687).
 *
 * A Civitai lane records a succeeded workflow's ids through the pipeline's
 * recorder before its output downloads (the lane's own call is
 * `civitai-runtime.test.ts`'s). These kill what would lose them again on a
 * restart: ids that only reach the row at settle, a write that clobbers the
 * render lease or the row's other render facts, a write onto a row that
 * already left `pending`, and a sweep reclaim that drops `meta.render`. They
 * need the real row, the real SQL merge and the real guarded reclaim.
 */
describe.skipIf(!ready)("a paid output recorded before its download (#687)", () => {
  const PAID = { predictionId: "wf-687", outputId: "blob-687", modelSlug: CIVITAI_QWEN_IMAGE_21_SLUG };
  const PAID_RENDER = { predictionId: "wf-687", undeliveredOutputId: "blob-687", modelSlug: CIVITAI_QWEN_IMAGE_21_SLUG };

  it("lands on the pending row mid-render, and a reclaim of the dead render keeps it on offer", async () => {
    const ownerId = await sweepOwner("images-int-paid-output");
    let reached: (imageId: string) => void = () => undefined;
    const recorded = new Promise<string>((resolve) => {
      reached = resolve;
    });
    let die: () => void = () => undefined;
    const downloading = new Promise<void>((resolve) => {
      die = resolve;
    });

    const pipeline = runImagePipeline({
      asset: { ownerId, kind: "entity", entityKind: "world", meta: { render: { seed: 7 } } },
      produce: async (asset) => {
        await recordPaidRenderOutput(PAID);
        reached(asset.id);
        await downloading;
        throw new Error("the render died mid-download");
      },
    });
    const imageId = await recorded;

    // Mid-download: still pending and leased, with the ids beside the row's
    // other render facts.
    const midRender = await imageRow(imageId);
    expect(midRender?.status).toBe("pending");
    expect(imageMeta(midRender?.meta)).toMatchObject({ render: { seed: 7, ...PAID_RENDER } });
    expect(typeof imageMeta(midRender?.meta)[RENDER_LEASE_META_KEY]).toBe("number");

    // The process dies: the lease goes quiet and the sweep reclaims the row,
    // keeping the render record — so the row offers the paid output.
    const later = new Date(Date.now() + JOB_STALE_MS + MINUTE);
    expect(await reclaimStalePendingRows(later, ownerId)).toEqual([imageId]);
    const reclaimed = await imageRow(imageId);
    expect(reclaimed?.status).toBe("failed");
    expect(imageMeta(reclaimed?.meta)).toMatchObject({ render: { seed: 7, ...PAID_RENDER } });
    if (reclaimed === undefined) throw new Error("the reclaimed row is gone");
    expect(paidOutputOffer(reclaimed)).toEqual({
      state: "on_offer",
      output: { imageId, workflowId: "wf-687", blobId: "blob-687" },
    });

    // A produce that throws records no attempt of its own, so the ids survive
    // that settle too.
    die();
    expect(await pipeline).toEqual({ imageId, status: "failed" });
    const thrown = await imageRow(imageId);
    if (thrown === undefined) throw new Error("the thrown render's row is gone");
    expect(paidOutputOffer(thrown).state).toBe("on_offer");
  });

  it("is replaced by the attempt's own record when the render settles", async () => {
    const ownerId = await sweepOwner("images-int-paid-settled");
    const attempt = { predictionId: "wf-687", modelSlug: CIVITAI_QWEN_IMAGE_21_SLUG };

    const failed = await runImagePipeline({
      asset: { ownerId, kind: "entity", entityKind: "world" },
      produce: async () => {
        await recordPaidRenderOutput(PAID);
        return { ok: false, error: "civitai_output_too_large; retry=never", meta: { render: attempt } };
      },
    });
    const saved = await runImagePipeline({
      asset: { ownerId, kind: "entity", entityKind: "world" },
      produce: async () => {
        await recordPaidRenderOutput(PAID);
        return { ok: true, image: monogramSvg("Paid"), meta: { render: attempt } };
      },
    });
    // A lane whose ruled failure shape is a THROW (the avatar lane) hands its
    // attempt record over on the error itself (#686), and the failed row
    // records it exactly as a returned failure's.
    const thrown = await runImagePipeline({
      asset: { ownerId, kind: "entity", entityKind: "world" },
      produce: async () => {
        await recordPaidRenderOutput(PAID);
        throw new ImageProduceError("civitai_output_too_large; retry=never", { render: attempt });
      },
    });

    const failedRow = await imageRow(failed.imageId);
    const savedRow = await imageRow(saved.imageId);
    const thrownRow = await imageRow(thrown.imageId);
    expect(failedRow?.status).toBe("failed");
    expect(savedRow?.status).toBe("ready");
    expect(thrownRow?.status).toBe("failed");
    expect(imageMeta(thrownRow?.meta).error).toBe("civitai_output_too_large; retry=never");
    for (const row of [failedRow, savedRow, thrownRow]) {
      expect(imageMeta(row?.meta).render).toEqual(attempt);
      if (row !== undefined) expect(paidOutputOffer(row).state).toBe("none");
    }
  });

  it("merges into meta.render in SQL, keeping the lease, and never touches a row that left pending", async () => {
    const ownerId = await sweepOwner("images-int-paid-write");
    const record = { predictionId: "wf-687", undeliveredOutputId: "blob-687", modelSlug: CIVITAI_QWEN_IMAGE_21_SLUG };

    const pending = await createImageAsset({ ownerId, kind: "entity", entityKind: "world", meta: { render: { seed: 3 }, lookKey: "abc" } });
    expect(await refreshRenderLease(pending.id, 1_000)).toBe(true);
    expect(await recordPendingRenderOutput(pending.id, record)).toBe(true);
    expect((await imageRow(pending.id))?.meta).toEqual({
      render: { seed: 3, ...record },
      lookKey: "abc",
      [RENDER_LEASE_META_KEY]: 1_000,
    });

    // A row with no render object yet gains one.
    const bare = await createImageAsset({ ownerId, kind: "entity", entityKind: "world" });
    expect(await recordPendingRenderOutput(bare.id, record)).toBe(true);
    expect(imageMeta((await imageRow(bare.id))?.meta).render).toEqual(record);

    const settled = await createImageAsset({ ownerId, kind: "entity", entityKind: "world", meta: { render: { seed: 4 } } });
    await failImage(settled.id, "provider exploded");
    expect(await recordPendingRenderOutput(settled.id, record)).toBe(false);
    expect(imageMeta((await imageRow(settled.id))?.meta).render).toEqual({ seed: 4 });
  });

  /**
   * PROTECTS (PR #692 review): the lane stops waiting for an early record
   * after a few seconds while its UPDATE runs on. A scene's first rung whose
   * record is that slow, and whose download then fails for good, hands the
   * row to its fallback rung — which drops the first rung's ids and may
   * record its own. The first rung's late UPDATE, guarded on `pending` alone,
   * used to land after that and overwrite them: a restart during the fallback
   * rung's download then offered the first rung's gone output and lost the
   * fallback rung's real one. Each record now names its attempt and lands
   * only while the row still names that attempt.
   */
  it("fences an early record to its attempt: a late record from an attempt the row moved past never overwrites", async () => {
    const ownerId = await sweepOwner("images-int-paid-fence");
    const first = { predictionId: "wf-multi", undeliveredOutputId: "blob-multi", modelSlug: CIVITAI_QWEN_IMAGE_21_SLUG };
    const fallback = { predictionId: "wf-edit", undeliveredOutputId: "blob-edit", modelSlug: CIVITAI_QWEN_IMAGE_21_SLUG };
    const row = await createImageAsset({ ownerId, kind: "scene", meta: { [RENDER_ATTEMPT_META_KEY]: "multi_edit" } });

    // The chain moves to its fallback rung: the row now names that rung and
    // holds no ids, and the fallback rung records its own.
    await db().update(images).set({ meta: { [RENDER_ATTEMPT_META_KEY]: "edit" } }).where(eq(images.id, row.id));
    expect(await recordPendingRenderOutput(row.id, fallback, "edit")).toBe(true);

    // The first rung's slow record lands afterwards, and is refused.
    expect(await recordPendingRenderOutput(row.id, first, "multi_edit")).toBe(false);
    // So is a record that names no attempt at all, on a row that names one.
    expect(await recordPendingRenderOutput(row.id, first)).toBe(false);
    expect(imageMeta((await imageRow(row.id))?.meta).render).toEqual(fallback);

    // A ready settle retires the fence with the lease.
    const saved = await saveImageBuffer(row.id, monogramSvg("Fenced"));
    expect(saved?.status).toBe("ready");
    expect(imageMeta(saved?.meta)).not.toHaveProperty(RENDER_ATTEMPT_META_KEY);
  });

  it("still lands the pipeline's ordinary record, which names no attempt, on a row that names none", async () => {
    const ownerId = await sweepOwner("images-int-paid-unfenced");

    const outcome = await runImagePipeline({
      asset: { ownerId, kind: "entity", entityKind: "world" },
      produce: async () => {
        await recordPaidRenderOutput(PAID);
        return { ok: false, error: "the render died" };
      },
    });

    const failed = await imageRow(outcome.imageId);
    if (failed === undefined) throw new Error("the failed row is gone");
    expect(imageMeta(failed.meta).render).toMatchObject(PAID_RENDER);
    expect(paidOutputOffer(failed).state).toBe("on_offer");
  });
});
