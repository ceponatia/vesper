import fs from "node:fs/promises";
import path from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { and, eq, inArray } from "drizzle-orm";
import { CIVITAI_QWEN_IMAGE_21_SLUG } from "@vesper/image-system/catalog";
import { emptyCharacterProfile } from "@/contracts";
import { DiagnosticCollector } from "@/contracts/diagnostics";
import { expectDiagnostic } from "@/test/diagnostics";
import { claimJobSlot, laneHealth, recordProviderOutcome, resetProviderHealth } from "@/server/api";

/**
 * **A failed portrait, avatar or scene whose render was paid for is recovered
 * onto its own row, never paid for twice, and never loses its offer to a
 * recovery that did not finish** (#686).
 *
 * Each case kills one way that promise would break under the real row
 * transitions, the real sweep reclaim and real files on disk:
 *
 * - a recovery that submits a new workflow, or that a second request runs in
 *   parallel (two downloads, two installs);
 * - a failed recovery that loses the offer (a transient failure that leaves
 *   the row pending or moves retention's clock), or keeps offering an output
 *   the provider has shown is gone;
 * - a recovery whose process dies leaving a row nobody can recover again;
 * - a recovered avatar that moves the character's portrait pointer (owner
 *   ruling 2026-10-02: it lands as a ready candidate);
 * - a reference view recovered here, outside its sheet's own rules.
 *
 * The transport's read-only fetch of a paid output is the one collaborator
 * replaced: it is the provider's network call, and these claims are about the
 * rows and the bytes on disk. Everything else is real.
 */
vi.mock("../ai", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../ai")>();
  return { ...actual, recoverCivitaiOutput: vi.fn() };
});

const authState = vi.hoisted(() => ({
  user: { id: "", email: "", name: "Image recovery", role: "user" as const },
}));
vi.mock("@/server/auth", async () => (await import("@/server/test-support")).routeAuthModule(authState));

import { recoverCivitaiOutput } from "../ai";
import { POST as recoverRoute } from "../../app/api/images/[id]/recover/route";
import { activeJobCount, characters, db, images, jobs, JOB_HEARTBEAT_INTERVAL_MS, JOB_STALE_MS, MAX_CONCURRENT_JOBS_PER_USER, usageCounters } from "../db";
import { absoluteImagePath } from "./paths";
import {
  apiRequest,
  bindAuthUser,
  endTestPool,
  expectApiError,
  expectJson,
  probeIntegrationDb,
  purgeOwnerRows,
  routeCtx,
  seedTestUser,
  testPngBuffer,
  withTempDataRoot,
  type TempDataRoot,
} from "@/server/test-support";
import { listOwnedPortraits } from "../../app/api/characters/[id]/portraits/owned";
import { createImageAsset, failImage, imageMeta, readImageBytes, RENDER_LEASE_META_KEY, saveImageBuffer, type ImageKind } from "./asset-storage";
import { deleteOwnedImage } from "./asset-deletion";
import { cloneEntityImages } from "./asset-clone";
import { reclaimStalePendingRows } from "./asset-maintenance";
import {
  IMAGE_OUTPUT_EXPIRED,
  IMAGE_OUTPUT_RECOVERED,
  IMAGE_OUTPUT_UNAVAILABLE,
  imageOutputRecoverable,
  RECOVERY_CLAIM_META_KEY,
  recoverImageOutput,
} from "./image-output-recovery";
import { PAID_OUTPUT_UNAVAILABLE_KEY, paidOutputOffer } from "./paid-output";

// These claims depend on guarded row transitions, the sweep's own reclaim and
// the file the one webp writer leaves on disk.
const ready = await probeIntegrationDb("image-output-recovery.int.test", "images");
const mockRecover = vi.mocked(recoverCivitaiOutput);

const WORKFLOW_ID = "civitai-workflow-in-place";
const BLOB_ID = "civitai-blob-in-place";
const UNDELIVERED = "Civitai output download failed (civitai_output_undelivered; retry=reconcile)";
const RENDER = { modelSlug: CIVITAI_QWEN_IMAGE_21_SLUG, predictionId: WORKFLOW_ID, undeliveredOutputId: BLOB_ID };

let ownerId = "";
const extraOwnerIds: string[] = [];
let temp: TempDataRoot | undefined;

beforeAll(async () => {
  if (!ready) return;
  temp = await withTempDataRoot("vesper-image-output-recovery-int");
  const owner = await seedTestUser("image-output-recovery");
  ownerId = owner.id;
  bindAuthUser(authState, owner);
});
afterAll(async () => {
  if (ready) await purgeOwnerRows([ownerId, ...extraOwnerIds]);
  await temp?.cleanup();
  await endTestPool();
});
beforeEach(() => {
  mockRecover.mockReset();
  resetProviderHealth();
  // No network at all: the only provider call a recovery makes is the mocked
  // read-only fetch above, so any real request here would be a submit.
  vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("no network in this suite"));
});
afterEach(() => {
  expect(vi.mocked(globalThis.fetch)).not.toHaveBeenCalled();
  vi.mocked(globalThis.fetch).mockRestore();
});

async function character(): Promise<string> {
  const [row] = await db()
    .insert(characters)
    .values({ ownerId, name: "In-place recovery fixture", profile: emptyCharacterProfile() })
    .returning({ id: characters.id });
  if (!row) throw new Error("the fixture character did not insert");
  return row.id;
}

/**
 * A render of `kind` that was billed and then failed undelivered, as its lane
 * leaves it: a failed row recording the workflow and the output under
 * `meta.render`, with the failure stamp retention reads.
 */
async function failedPaidRender(kind: ImageKind, characterId: string, meta: Record<string, unknown> = {}) {
  const reserved = await createImageAsset({
    ownerId,
    kind,
    entityKind: "character",
    entityId: characterId,
    prompt: `the ${kind} prompt`,
    meta: { model: CIVITAI_QWEN_IMAGE_21_SLUG, ...meta },
  });
  const failed = await failImage(reserved.id, UNDELIVERED, { render: RENDER });
  if (failed?.status !== "failed") throw new Error("the fixture render did not fail");
  return failed;
}

async function imageRow(imageId: string) {
  const [row] = await db().select().from(images).where(eq(images.id, imageId));
  return row;
}

async function recoveryJob(imageId: string) {
  const rows = await db().select().from(jobs).where(eq(jobs.ownerId, ownerId));
  return rows.find((job) => {
    const payload: unknown = job.payload;
    if (payload === null || typeof payload !== "object" || Array.isArray(payload)) return false;
    const record = payload as Record<string, unknown>;
    return record.imageId === imageId && record.recovery === true;
  });
}

/** Poll the persisted result of the detached heartbeat; ordinary timers remain real in heartbeat tests. */
async function waitForRecoveryJobDone(imageId: string, jobId: string) {
  for (let attempt = 0; attempt < 100; attempt++) {
    const job = await recoveryJob(imageId);
    if (job?.id === jobId && job.status === "done") return job;
    await new Promise<void>((resolve) => setTimeout(resolve, 100));
  }
  throw new Error("the recovery heartbeat did not settle its job within the bounded wait");
}

async function waitForRenderLeaseAfter(imageId: string, previousLease: unknown): Promise<void> {
  if (typeof previousLease !== "number") throw new Error("the initial image lease is missing");
  for (let attempt = 0; attempt < 100; attempt++) {
    const row = await imageRow(imageId);
    const lease = imageMeta(row?.meta)[RENDER_LEASE_META_KEY];
    if (typeof lease === "number" && lease > previousLease) return;
    await new Promise<void>((resolve) => setTimeout(resolve, 100));
  }
  throw new Error("the completed job heartbeat did not refresh the image lease within the bounded wait");
}

/** A download held open until the test lets it land — a recovery caught mid-flight. */
function heldDownload() {
  let land: (answer: Awaited<ReturnType<typeof recoverCivitaiOutput>>) => void = () => undefined;
  const started = new Promise<void>((resolveStarted) => {
    mockRecover.mockImplementation(() => new Promise((resolve) => {
      land = resolve;
      resolveStarted();
    }));
  });
  return { started, land: (answer: Awaited<ReturnType<typeof recoverCivitaiOutput>>) => land(answer) };
}

describe.skipIf(!ready)("recovering a paid output in place (#686)", () => {
  const postRecovery = (imageId: string) => recoverRoute(
    apiRequest(`/api/images/${imageId}/recover`, { method: "POST" }),
    routeCtx({ id: imageId }),
  );

  it("routes recovery through image admission, reuses stored output ids, and charges no render budget", async () => {
    const failed = await failedPaidRender("avatar", await character());
    mockRecover.mockResolvedValue({ ok: true, image: await testPngBuffer(600, 800) });

    const body = await expectJson<{ image: { id: string; status: string; recoverable: boolean } }>(await postRecovery(failed.id), 200);

    expect(body.image).toMatchObject({ id: failed.id, status: "ready", recoverable: false });
    expect(mockRecover).toHaveBeenCalledTimes(1);
    expect(mockRecover).toHaveBeenCalledWith({ workflowId: WORKFLOW_ID, blobId: BLOB_ID });
    expect(await db().select({ id: usageCounters.id }).from(usageCounters).where(and(
      eq(usageCounters.ownerId, ownerId), eq(usageCounters.kind, "provider_image_day"),
    ))).toEqual([]);
  });

  it("uses the shared image_generate bucket rather than the looser write window", async () => {
    const probe = await seedTestUser("image-recovery-rate-limit");
    extraOwnerIds.push(probe.id);
    const original = authState.user;
    bindAuthUser(authState, probe);
    try {
      // The resource belongs to the suite owner, so every admitted request
      // ends at the owner-scoped 404 after consuming this user's image bucket.
      for (let request = 0; request < 12; request++) {
        await expectApiError(await postRecovery("rate-limit-probe-image"), 404, "not_found");
      }
      const denied = await postRecovery("rate-limit-probe-image");
      const error = await expectApiError(denied, 429, "rate_limited");
      expect(denied.headers.get("RateLimit-Limit")).toBe("12");
      expect(error.message).toContain("image_generate");
    } finally {
      authState.user = original;
    }
  });

  it("maps a full owner job cap to the shared 429 without fetching or claiming the offer", async () => {
    const failed = await failedPaidRender("scene", await character());
    const heldJobIds: string[] = [];
    for (let index = 0; index < MAX_CONCURRENT_JOBS_PER_USER; index++) {
      const claim = await claimJobSlot({ ownerId, type: "entity_image", payload: { routeCap: index } });
      if (!claim.ok) throw new Error("could not fill the route admission cap");
      heldJobIds.push(claim.jobId);
    }
    try {
      await expectApiError(await postRecovery(failed.id), 429, "too_many_active_jobs");
      expect(mockRecover).not.toHaveBeenCalled();
      const row = await imageRow(failed.id);
      if (row === undefined) throw new Error("the job-cap refused recovery row is gone");
      expect(imageOutputRecoverable(row)).toBe(true);
    } finally {
      await db().update(jobs).set({ status: "done", finishedAt: new Date() }).where(inArray(jobs.id, heldJobIds));
    }
  });

  it("applies image-lane backpressure before service work", async () => {
    const failed = await failedPaidRender("avatar", await character());
    for (let failures = 0; failures < 100 && laneHealth("image") !== "unhealthy"; failures++) {
      recordProviderOutcome("image", false);
    }
    try {
      expect(laneHealth("image")).toBe("unhealthy");
      await expectApiError(await postRecovery(failed.id), 503, "temporarily_unavailable");
      expect(mockRecover).not.toHaveBeenCalled();
      const row = await imageRow(failed.id);
      if (row === undefined) throw new Error("the backpressure-refused recovery row is gone");
      expect(imageOutputRecoverable(row)).toBe(true);
    } finally {
      resetProviderHealth();
    }
  });

  it("trips image backpressure from transient paid-output failures, while permanent outcomes stay neutral", async () => {
    const failed = await failedPaidRender("avatar", await character());
    mockRecover.mockResolvedValue({ ok: false, permanent: true, error: "output gone" });
    await expectApiError(await postRecovery(failed.id), 409, "expired");
    expect(laneHealth("image")).toBe("healthy");

    const decodeFailure = await failedPaidRender("scene", await character());
    mockRecover.mockResolvedValue({ ok: true, image: Buffer.from("not an image") });
    await expectApiError(await postRecovery(decodeFailure.id), 409, "expired");
    expect(laneHealth("image")).toBe("healthy");

    for (let attempt = 0; attempt < 5; attempt++) {
      const transient = await failedPaidRender("portrait_variant", await character());
      mockRecover.mockResolvedValue({ ok: false, permanent: false, error: "provider temporarily unavailable" });
      await expectApiError(await postRecovery(transient.id), 409, "unavailable");
    }
    expect(laneHealth("image")).toBe("unhealthy");
    const shed = await failedPaidRender("avatar", await character());
    await expectApiError(await postRecovery(shed.id), 503, "temporarily_unavailable");
    expect(mockRecover).toHaveBeenCalledTimes(7);
    expect(imageOutputRecoverable(await imageRow(shed.id) ?? shed)).toBe(true);
  });

  it("maps exact install quota refusal to 429 and leaves the offer and stage recoverable", async () => {
    const previousLimit = process.env.LIMIT_STORAGE_BYTES;
    process.env.LIMIT_STORAGE_BYTES = "1";
    try {
      const failed = await failedPaidRender("scene", await character());
      mockRecover.mockResolvedValue({ ok: true, image: await testPngBuffer(600, 800) });

      await expectApiError(await postRecovery(failed.id), 429, "storage_quota_exceeded");

      const row = await imageRow(failed.id);
      if (row === undefined) throw new Error("the quota-refused recovery row is gone");
      expect(row.status).toBe("failed");
      expect(imageOutputRecoverable(row)).toBe(true);
      const siblings = await fs.readdir(path.dirname(absoluteImagePath(row)));
      expect(siblings.some((name) => name.endsWith(".pending.webp"))).toBe(false);
    } finally {
      if (previousLimit === undefined) delete process.env.LIMIT_STORAGE_BYTES;
      else process.env.LIMIT_STORAGE_BYTES = previousLimit;
    }
  });

  it("admits recovery beside ordinary jobs under the shared owner cap, then frees the slot", async () => {
    const first = await failedPaidRender("avatar", await character());
    const second = await failedPaidRender("portrait_variant", await character());
    const ordinaryJobIds: string[] = [];
    for (let index = 0; index < MAX_CONCURRENT_JOBS_PER_USER - 1; index++) {
      const claim = await claimJobSlot({ ownerId, type: "entity_image", payload: { recoveryAdmission: index } });
      expect(claim.ok).toBe(true);
      if (claim.ok) ordinaryJobIds.push(claim.jobId);
    }
    const held = heldDownload();
    const inFlight = recoverImageOutput({ imageId: first.id, ownerId });
    await held.started;

    expect(await activeJobCount(ownerId)).toBe(MAX_CONCURRENT_JOBS_PER_USER);
    expect(await recoverImageOutput({ imageId: second.id, ownerId })).toEqual({
      status: "job_cap", active: MAX_CONCURRENT_JOBS_PER_USER, limit: MAX_CONCURRENT_JOBS_PER_USER,
    });
    expect(mockRecover).toHaveBeenCalledTimes(1);
    const refused = await imageRow(second.id);
    if (refused === undefined) throw new Error("the refused recovery row is gone");
    expect(imageOutputRecoverable(refused)).toBe(true);

    held.land({ ok: true, image: await testPngBuffer(600, 800) });
    expect((await inFlight).status).toBe("recovered");
    expect(await activeJobCount(ownerId)).toBe(MAX_CONCURRENT_JOBS_PER_USER - 1);
    mockRecover.mockResolvedValue({ ok: true, image: await testPngBuffer(600, 800) });
    expect((await recoverImageOutput({ imageId: second.id, ownerId })).status).toBe("recovered");
    await db().update(jobs).set({ status: "done", finishedAt: new Date() }).where(inArray(jobs.id, ordinaryJobIds));
  });

  it("refuses exact encoded-byte quota and restores the paid offer while settling its job", async () => {
    const previousLimit = process.env.LIMIT_STORAGE_BYTES;
    process.env.LIMIT_STORAGE_BYTES = "1";
    try {
      const failed = await failedPaidRender("scene", await character());
      mockRecover.mockResolvedValue({ ok: true, image: await testPngBuffer(600, 800) });

      expect(await recoverImageOutput({ imageId: failed.id, ownerId })).toMatchObject({ status: "quota" });

      const row = await imageRow(failed.id);
      if (row === undefined) throw new Error("the quota-refused recovery row is gone");
      expect(row?.status).toBe("failed");
      expect(imageOutputRecoverable(row)).toBe(true);
      expect(imageMeta(row?.meta)).not.toHaveProperty(RECOVERY_CLAIM_META_KEY);
      await expect(fs.access(absoluteImagePath(row))).rejects.toThrow();
      expect((await recoveryJob(failed.id))?.status).toBe("done");
      const siblings = await fs.readdir(path.dirname(absoluteImagePath(failed)));
      expect(siblings.some((name) => name.endsWith(".pending.webp"))).toBe(false);
    } finally {
      if (previousLimit === undefined) delete process.env.LIMIT_STORAGE_BYTES;
      else process.env.LIMIT_STORAGE_BYTES = previousLimit;
    }
  });

  it("does not install a staged recovery after its job heartbeat goes stale, then permits a fresh retry", async () => {
    const failed = await failedPaidRender("scene", await character());
    vi.useFakeTimers({ toFake: ["Date", "setInterval", "clearInterval"] });
    try {
      const held = heldDownload();
      const inFlight = recoverImageOutput({ imageId: failed.id, ownerId });
      await held.started;
      const job = await recoveryJob(failed.id);
      if (job === undefined) throw new Error("the recovery job was not committed with its image claim");
      await db().update(jobs)
        .set({ heartbeatAt: new Date(Date.now() - JOB_STALE_MS - 1) })
        .where(eq(jobs.id, job.id));

      // Do not advance the renewal interval: this case specifically presents
      // a stale job to install, regardless of how slowly the integration runner runs.
      held.land({ ok: true, image: await testPngBuffer(600, 800) });
      expect((await inFlight).status).toBe("unavailable");

      const row = await imageRow(failed.id);
      if (row === undefined) throw new Error("the stale recovery row is gone");
      expect(row.status).toBe("failed");
      expect(imageOutputRecoverable(row)).toBe(true);
      await expect(fs.access(absoluteImagePath(row))).rejects.toThrow();
      expect(await activeJobCount(ownerId)).toBe(0);
      const siblings = await fs.readdir(path.dirname(absoluteImagePath(row)));
      expect(siblings.some((name) => name.endsWith(".pending.webp"))).toBe(false);
    } finally {
      vi.useRealTimers();
    }

    mockRecover.mockReset();
    mockRecover.mockResolvedValue({ ok: true, image: await testPngBuffer(600, 800) });
    expect((await recoverImageOutput({ imageId: failed.id, ownerId })).status).toBe("recovered");
  });

  it("stops image-lease renewal when the owned job renewal matches no row, then lets the hung claim age and reclaim", async () => {
    const failed = await failedPaidRender("scene", await character());
    vi.useFakeTimers({ toFake: ["Date", "setInterval", "clearInterval"] });
    try {
      const held = heldDownload();
      const inFlight = recoverImageOutput({ imageId: failed.id, ownerId });
      await held.started;
      const job = await recoveryJob(failed.id);
      const claimed = await imageRow(failed.id);
      if (job === undefined || claimed === undefined) throw new Error("the recovery claims were not committed");
      const originalLease = imageMeta(claimed.meta)[RENDER_LEASE_META_KEY];
      await db().update(jobs).set({ status: "done", finishedAt: new Date() }).where(eq(jobs.id, job.id));

      await vi.advanceTimersByTimeAsync(JOB_HEARTBEAT_INTERVAL_MS);
      const afterFailedRenewal = await imageRow(failed.id);
      expect(imageMeta(afterFailedRenewal?.meta)[RENDER_LEASE_META_KEY]).toBe(originalLease);
      const later = new Date(Date.now() + JOB_STALE_MS + 1);
      expect(await reclaimStalePendingRows(later, ownerId)).toContain(failed.id);
      const reclaimed = await imageRow(failed.id);
      if (reclaimed === undefined) throw new Error("the reclaimed recovery row is gone");
      expect(reclaimed.status).toBe("failed");
      expect(imageOutputRecoverable(reclaimed)).toBe(true);

      held.land({ ok: false, permanent: false, error: "provider request remained hung" });
      expect((await inFlight).status).toBe("unavailable");
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps the job-live recovery admissible after only the image lease is reclaimed", async () => {
    const failed = await failedPaidRender("avatar", await character());
    vi.useFakeTimers({ toFake: ["Date", "setInterval", "clearInterval"] });
    try {
      const held = heldDownload();
      const inFlight = recoverImageOutput({ imageId: failed.id, ownerId });
      await held.started;
      const initial = await imageRow(failed.id);
      if (initial === undefined) throw new Error("the recovery image row is gone");
      const initialLease = imageMeta(initial.meta)[RENDER_LEASE_META_KEY];

      await vi.advanceTimersByTimeAsync(JOB_HEARTBEAT_INTERVAL_MS);
      await waitForRenderLeaseAfter(failed.id, initialLease);
      const renewed = await imageRow(failed.id);
      if (renewed === undefined) throw new Error("the renewed recovery image row is gone");
      expect(imageMeta(renewed.meta)[RENDER_LEASE_META_KEY]).toBeGreaterThan(initialLease as number);
      expect(await activeJobCount(ownerId)).toBe(1);
      await db().update(images).set({
        meta: { ...imageMeta(renewed.meta), [RENDER_LEASE_META_KEY]: Date.now() - JOB_STALE_MS - 1 },
      }).where(eq(images.id, failed.id));

      expect(await reclaimStalePendingRows(new Date(), ownerId)).toContain(failed.id);
      expect(await activeJobCount(ownerId)).toBe(1);
      held.land({ ok: true, image: await testPngBuffer(600, 800) });
      expect((await inFlight).status).toBe("recovered");
      expect((await imageRow(failed.id))?.status).toBe("ready");
      expect(await activeJobCount(ownerId)).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("serializes a paid-output recovery against a clone installing for the same destination owner", async () => {
    const bytes = await testPngBuffer(600, 800);
    const source = await createImageAsset({
      ownerId,
      kind: "avatar",
      entityKind: "character",
      entityId: "recovery-clone-race-source",
    });
    const sourceReady = await saveImageBuffer(source.id, bytes);
    if (sourceReady?.status !== "ready") throw new Error("the clone race source did not store");
    const destination = await seedTestUser("image-recovery-clone-race");
    extraOwnerIds.push(destination.id);
    const failed = await createImageAsset({ ownerId: destination.id, kind: "avatar" });
    await failImage(failed.id, UNDELIVERED, { render: RENDER });
    const previousLimit = process.env.LIMIT_STORAGE_BYTES;
    process.env.LIMIT_STORAGE_BYTES = String(sourceReady.bytes);
    mockRecover.mockResolvedValue({ ok: true, image: bytes });
    try {
      const [cloneMap, recovery] = await Promise.all([
        cloneEntityImages(
          "character", "recovery-clone-race-source", ownerId,
          "recovery-clone-race-target", destination.id,
        ),
        recoverImageOutput({ imageId: failed.id, ownerId: destination.id }),
      ]);

      const destinationRows = await db().select().from(images).where(eq(images.ownerId, destination.id));
      expect(destinationRows.filter((row) => row.status === "ready")).toHaveLength(1);
      expect(destinationRows.reduce((total, row) => total + row.bytes, 0)).toBe(sourceReady.bytes);
      expect([cloneMap.has(source.id), recovery.status === "recovered"].filter(Boolean)).toHaveLength(1);
      expect(await activeJobCount(destination.id)).toBe(0);
      const siblings = await fs.readdir(path.dirname(absoluteImagePath(failed)));
      expect(siblings.filter((name) => name.endsWith(".webp"))).toHaveLength(1);
      expect(siblings.some((name) => name.endsWith(".pending.webp"))).toBe(false);
      if (cloneMap.size === 0) expect(recovery.status).toBe("recovered");
      else expect(recovery.status).toBe("quota");
    } finally {
      if (previousLimit === undefined) delete process.env.LIMIT_STORAGE_BYTES;
      else process.env.LIMIT_STORAGE_BYTES = previousLimit;
    }
  });

  it.each([
    ["a portrait variant", "portrait_variant", {}],
    ["an avatar", "avatar", {}],
    ["a scene", "scene", {}],
    ["a selfie", "scene", { flavor: "selfie" }],
  ] as const)("stores %s's paid output on its own row from its stored ids, with no new render", async (_label, kind, meta) => {
    const characterId = await character();
    const failed = await failedPaidRender(kind, characterId, meta);
    expect(imageOutputRecoverable(failed)).toBe(true);
    mockRecover.mockResolvedValue({ ok: true, image: await testPngBuffer(900, 1000) });
    const sink = new DiagnosticCollector();

    const result = await recoverImageOutput({ imageId: failed.id, ownerId, sink });

    expect(result.status).toBe("recovered");
    expect((await recoveryJob(failed.id))?.status).toBe("done");
    expect(mockRecover).toHaveBeenCalledTimes(1);
    expect(mockRecover).toHaveBeenCalledWith({ workflowId: WORKFLOW_ID, blobId: BLOB_ID });
    expectDiagnostic(sink, IMAGE_OUTPUT_RECOVERED);
    const row = await imageRow(failed.id);
    expect(row?.status).toBe("ready");
    expect(row?.bytes).toBeGreaterThan(0);
    if (row === undefined) throw new Error("the recovered row is gone");
    expect(await readImageBytes(row)).not.toBeNull();
    const stored = imageMeta(row.meta);
    // In place: the row names the workflow and output, never another row.
    expect(stored.recoveredFrom).toMatchObject({ workflowId: WORKFLOW_ID, blobId: BLOB_ID });
    expect(stored.recoveredFrom).not.toHaveProperty("imageId");
    // Cropped toward the lane's 3:4 from the decoded 900x1000 original.
    expect(stored).toMatchObject({ width: 750, height: 1000, ...meta });
    for (const key of ["error", "failedAt", RENDER_LEASE_META_KEY, RECOVERY_CLAIM_META_KEY, PAID_OUTPUT_UNAVAILABLE_KEY]) {
      expect(stored).not.toHaveProperty(key);
    }
    expect(imageOutputRecoverable(row)).toBe(false);
  });

  it("never moves the character's portrait pointer: a recovered avatar is a ready candidate", async () => {
    const characterId = await character();
    const current = await createImageAsset({ ownerId, kind: "avatar", entityKind: "character", entityId: characterId });
    await saveImageBuffer(current.id, await testPngBuffer());
    await db().update(characters).set({ avatarImageId: current.id }).where(eq(characters.id, characterId));
    const failed = await failedPaidRender("avatar", characterId);
    mockRecover.mockResolvedValue({ ok: true, image: await testPngBuffer(600, 800) });

    expect((await recoverImageOutput({ imageId: failed.id, ownerId })).status).toBe("recovered");

    const [after] = await db().select({ avatarImageId: characters.avatarImageId }).from(characters).where(eq(characters.id, characterId));
    expect(after?.avatarImageId).toBe(current.id);
    // The studio's own list offers it as a ready candidate, no longer recoverable.
    const listed = (await listOwnedPortraits(ownerId, characterId)).find((row) => row.id === failed.id);
    expect(listed).toMatchObject({ status: "ready", recoverable: false });
  });

  it("answers busy while another recovery holds the row, and only one installs", async () => {
    const failed = await failedPaidRender("portrait_variant", await character());
    const held = heldDownload();

    const first = recoverImageOutput({ imageId: failed.id, ownerId });
    await held.started;
    expect((await imageRow(failed.id))?.status).toBe("pending");
    expect(await recoverImageOutput({ imageId: failed.id, ownerId })).toEqual({ status: "busy" });

    held.land({ ok: true, image: await testPngBuffer(600, 800) });
    expect((await first).status).toBe("recovered");
    expect(mockRecover).toHaveBeenCalledTimes(1);
    expect((await imageRow(failed.id))?.status).toBe("ready");
  });

  it("withdraws the offer when the provider shows the output is gone for good", async () => {
    const failed = await failedPaidRender("scene", await character());
    mockRecover.mockResolvedValue({ ok: false, permanent: true, error: "the blob is no longer available" });
    const sink = new DiagnosticCollector();

    expect(await recoverImageOutput({ imageId: failed.id, ownerId, sink })).toEqual({ status: "expired" });

    expectDiagnostic(sink, IMAGE_OUTPUT_EXPIRED);
    const row = await imageRow(failed.id);
    if (row === undefined) throw new Error("the withdrawn row is gone");
    expect(row.status).toBe("failed");
    expect(paidOutputOffer(row)).toEqual({ state: "withdrawn" });
    expect((await recoveryJob(failed.id))?.status).toBe("done");
    expect(imageOutputRecoverable(row)).toBe(false);
    // The withdrawn offer is not fetched again.
    expect(await recoverImageOutput({ imageId: failed.id, ownerId })).toEqual({ status: "expired" });
    expect(mockRecover).toHaveBeenCalledTimes(1);
  });

  it("gives the row back on a transient failure with its original error and failure time, offer standing", async () => {
    const failed = await failedPaidRender("avatar", await character());
    const before = imageMeta(failed.meta);
    mockRecover.mockResolvedValue({ ok: false, permanent: false, error: "Civitai answered 503" });
    const sink = new DiagnosticCollector();

    expect(await recoverImageOutput({ imageId: failed.id, ownerId, sink })).toEqual({ status: "unavailable" });

    expectDiagnostic(sink, IMAGE_OUTPUT_UNAVAILABLE);
    const row = await imageRow(failed.id);
    if (row === undefined) throw new Error("the given-back row is gone");
    expect(row.status).toBe("failed");
    expect((await recoveryJob(failed.id))?.status).toBe("done");
    const stored = imageMeta(row.meta);
    // Retention's clock never moved, and nothing of the claim is left.
    expect(stored.error).toBe(before.error);
    expect(stored.failedAt).toBe(before.failedAt);
    expect(stored).not.toHaveProperty(RENDER_LEASE_META_KEY);
    expect(stored).not.toHaveProperty(RECOVERY_CLAIM_META_KEY);
    expect(imageOutputRecoverable(row)).toBe(true);
  });

  it("leaves a leased pending row when its process dies, which the sweep's reclaim returns to an offer", async () => {
    const failed = await failedPaidRender("scene", await character());
    const held = heldDownload();

    const dying = recoverImageOutput({ imageId: failed.id, ownerId });
    await held.started;
    const claimed = await imageRow(failed.id);
    expect(claimed?.status).toBe("pending");
    expect(typeof imageMeta(claimed?.meta)[RENDER_LEASE_META_KEY]).toBe("number");

    // The process is gone: its lease falls silent past the stale bound, and the
    // sweep reclaims the row, keeping the render record.
    const later = new Date(Date.now() + JOB_STALE_MS + 60_000);
    expect(await reclaimStalePendingRows(later, ownerId)).toContain(failed.id);
    const reclaimed = await imageRow(failed.id);
    if (reclaimed === undefined) throw new Error("the reclaimed row is gone");
    expect(reclaimed.status).toBe("failed");
    expect(imageMeta(reclaimed.meta).render).toMatchObject(RENDER);
    expect(imageOutputRecoverable(reclaimed)).toBe(true);

    // Settle the stranded run so the suite does not leak it: a transient end
    // leaves the reclaimed row an offer.
    held.land({ ok: false, permanent: false, error: "the process is gone" });
    expect((await dying).status).toBe("unavailable");
    const after = await imageRow(failed.id);
    if (after === undefined) throw new Error("the offered row is gone");
    expect(imageOutputRecoverable(after)).toBe(true);
  });

  it("settles only the lost image's job when its row is deleted during a held recovery", async () => {
    const failed = await failedPaidRender("portrait_variant", await character());
    const unrelated = await claimJobSlot({ ownerId, type: "entity_image", payload: { unrelatedRecovery: true } });
    if (!unrelated.ok) throw new Error("could not create the unrelated active job");
    vi.useFakeTimers({ toFake: ["Date", "setInterval", "clearInterval"] });
    try {
      const held = heldDownload();
      const recovering = recoverImageOutput({ imageId: failed.id, ownerId });
      await held.started;
      const recovery = await recoveryJob(failed.id);
      if (recovery === undefined) throw new Error("the recovery job was not committed");
      expect(await activeJobCount(ownerId)).toBe(2);
      expect(await deleteOwnedImage(failed.id, ownerId, { kind: "portrait_variant" })).toBe(true);

      await vi.advanceTimersByTimeAsync(JOB_HEARTBEAT_INTERVAL_MS);
      const settled = await waitForRecoveryJobDone(failed.id, recovery.id);
      expect(settled?.id).toBe(recovery.id);
      expect(settled?.status).toBe("done");
      expect(await activeJobCount(ownerId)).toBe(1);
      const [stillRunning] = await db().select().from(jobs).where(eq(jobs.id, unrelated.jobId));
      expect(stillRunning?.status).toBe("running");

      held.land({ ok: true, image: await testPngBuffer(600, 800) });
      expect(await recovering).toEqual({ status: "not_found" });
      expect(await imageRow(failed.id)).toBeUndefined();
      const siblings = await fs.readdir(path.dirname(absoluteImagePath(failed)));
      expect(siblings.some((name) => name.endsWith(".pending.webp"))).toBe(false);
      expect((await recoveryJob(failed.id))?.status).toBe("done");
      expect((await db().select().from(jobs).where(eq(jobs.id, unrelated.jobId)))[0]?.status).toBe("running");
    } finally {
      vi.useRealTimers();
      await db().update(jobs).set({ status: "done", finishedAt: new Date() }).where(eq(jobs.id, unrelated.jobId));
    }
  });

  it("answers ineligible for a reference view, which keeps its own recovery, and fetches nothing", async () => {
    const failed = await failedPaidRender("reference_view", await character());

    expect(await recoverImageOutput({ imageId: failed.id, ownerId })).toEqual({ status: "ineligible" });

    expect(mockRecover).not.toHaveBeenCalled();
    expect((await imageRow(failed.id))?.status).toBe("failed");
    expect(imageOutputRecoverable(failed)).toBe(false);
  });

  it("answers not_found for another owner's row", async () => {
    const failed = await failedPaidRender("avatar", await character());

    expect(await recoverImageOutput({ imageId: failed.id, ownerId: `${ownerId}-someone-else` })).toEqual({ status: "not_found" });
    expect(mockRecover).not.toHaveBeenCalled();
  });

  it("projects recoverable on the studio's list: a paid failure true, an unpaid failure and a ready row false", async () => {
    const characterId = await character();
    const paid = await failedPaidRender("portrait_variant", characterId);
    const unpaid = await createImageAsset({ ownerId, kind: "avatar", entityKind: "character", entityId: characterId });
    await failImage(unpaid.id, "provider exploded", { render: { modelSlug: CIVITAI_QWEN_IMAGE_21_SLUG, predictionId: WORKFLOW_ID } });
    const landed = await createImageAsset({ ownerId, kind: "avatar", entityKind: "character", entityId: characterId });
    await saveImageBuffer(landed.id, await testPngBuffer());

    const listed = new Map((await listOwnedPortraits(ownerId, characterId)).map((row) => [row.id, row.recoverable]));

    expect(listed.get(paid.id)).toBe(true);
    expect(listed.get(unpaid.id)).toBe(false);
    expect(listed.get(landed.id)).toBe(false);
  });
});
