import fs from "node:fs/promises";
import { and, eq, sql } from "drizzle-orm";
import sharp from "sharp";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { ImageGeneratorRun } from "@/contracts/images/image-generator";
import { IMAGE_GENERATOR_LAYERIZE_MODEL, type ImageGeneratorLayerizeManifest } from "@/contracts/images/image-generator-layerize";
import { imageGeneratorApi } from "@/lib/client/api/image-generator";
import { db, imageGeneratorRuns, images } from "@/server/db";
import {
  absoluteImagePath,
  createImageAsset,
  createImageGeneratorLayerizeRun,
  imageMeta,
  runImageGeneratorRun,
  saveOwnedImageBuffer,
} from "@/server/images";
import {
  apiRequest,
  bindAuthUser,
  endTestPool,
  expectJson,
  probeIntegrationDb,
  purgeOwnerRows,
  routeCtx,
  seedTestUser,
  testPngBuffer,
  withAuthUser,
  withTempDataRoot,
  type TempDataRoot,
} from "@/server/test-support";
import { GET as file } from "@/app/api/images/[id]/file/route";
import { POST as createLayerize } from "./runs/layerize/route";
import { DELETE as deleteRun, GET as getRun } from "./runs/[runId]/route";
import { POST as discardRun } from "./runs/[runId]/discard/route";
import { GET as getManifest } from "./runs/[runId]/layerize/manifest/route";
import { POST as retryCleanup } from "./runs/[runId]/wiro-cleanup/route";

const authState = vi.hoisted(() => ({
  user: { id: "", email: "", name: "Layerize integration", role: "admin" as const },
}));
vi.mock("@/server/auth", async () => (await import("@/server/test-support")).routeAuthModule(authState));
const ready = await probeIntegrationDb("Layerize Image Generator routes", "image_generator_runs");
const RUNS = "/api/admin/self/image-generator/runs";
const CREATE = `${RUNS}/layerize`;
const CDN = "https://cdn1.wiro.ai/synthetic-layerize";
const TOKEN = "synthetic-layerize-token";
const TASK_ID = "4413";
const ACK = { result: true, errors: [] };

let temp: TempDataRoot | undefined;
let ownerId = "";
let otherId = "";
let sourceId = "";
let tinyId = "";
let basePng: Buffer;
let layerPng: Buffer;
let topPng: Buffer;
let original: Buffer;

beforeAll(async () => {
  if (!ready) return;
  temp = await withTempDataRoot("vesper-layerize");
  const owner = await seedTestUser("layerize-admin", { role: "admin" });
  const other = await seedTestUser("layerize-foreign", { role: "admin" });
  ownerId = owner.id;
  otherId = other.id;
  bindAuthUser(authState, owner);
  basePng = await testPngBuffer(512, 512);
  const rectangle = await sharp({ create: {
    width: 12, height: 8, channels: 3, background: { r: 20, g: 90, b: 220 },
  } }).png().toBuffer();
  layerPng = await sharp({ create: {
    width: 24, height: 16, channels: 4, background: { r: 0, g: 0, b: 0, alpha: 0 },
  } }).composite([{ input: rectangle, left: 1, top: 1 }]).png().toBuffer();
  topPng = await sharp(layerPng).resize(36, 24).png().toBuffer();
  const composite = await sharp(basePng).composite([
    { input: layerPng, left: 4, top: 5 },
    { input: topPng, left: 35, top: 42 },
  ]).png().toBuffer();
  const source = await createImageAsset({ ownerId, kind: "generator_output" });
  expect((await saveOwnedImageBuffer(source.id, ownerId, composite))?.status).toBe("ready");
  sourceId = source.id;
  original = Buffer.from(await (await viewImage(sourceId)).arrayBuffer());
  const tiny = await createImageAsset({ ownerId, kind: "generator_output" });
  expect((await saveOwnedImageBuffer(tiny.id, ownerId, layerPng))?.status).toBe("ready");
  tinyId = tiny.id;
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

afterAll(async () => {
  await purgeOwnerRows([ownerId, otherId]);
  await temp?.cleanup();
  await endTestPool();
});

function viewImage(id: string) {
  return file(apiRequest(`/api/images/${id}/file`), routeCtx({ id }));
}

function readDetail(runId: string) {
  return getRun(apiRequest(`${RUNS}/${runId}`), routeCtx({ runId }));
}

function readManifest(runId: string) {
  return getManifest(apiRequest(`${RUNS}/${runId}/layerize/manifest`), routeCtx({ runId }));
}

function retry(runId: string) {
  return retryCleanup(apiRequest(`${RUNS}/${runId}/wiro-cleanup`, { method: "POST" }), routeCtx({ runId }));
}

function fixtureProvider(mode: "complete" | "missing-layer" | "invalid-manifest" | "wrong-size", enabled = true) {
  const calls = { submit: 0, cleanup: 0 };
  const cleanupSawCompleteImport: boolean[] = [];
  const receiptBeforePoll: boolean[] = [];
  let allowDelete = false;
  let runId: string | undefined;

  vi.stubEnv("WIRO_API_KEY", "synthetic-key");
  vi.stubEnv("WIRO_SECRET", "synthetic-secret");
  vi.stubEnv("WIRO_LAYERIZE_ENABLED", enabled ? "true" : undefined);
  vi.stubGlobal("fetch", vi.fn(async (input: string | URL, init?: RequestInit): Promise<Response> => {
    if (input === CREATE) {
      const response = await createLayerize(apiRequest(CREATE, { body: init?.body }), routeCtx());
      if (response.status === 201) {
        runId = (await expectJson<{ run: ImageGeneratorRun }>(response.clone(), 201)).run.id;
      }
      return response;
    }

    const url = new URL(input);
    if (url.href === `${CDN}/layers.json`) {
      // Deliberately shuffled. Geometry and order come only from the manifest.
      return Response.json({ data: [
        { url: `${CDN}/top.png`, z_index: mode === "invalid-manifest" ? 1 : 2,
          name: "Top", bounding_box: { absolute: [35, 42, 71, 66] } },
        { url: `${CDN}/base.png`, z_index: 0 },
        { url: `${CDN}/bottom.png`, z_index: 1,
          name: "Bottom", description: "Synthetic rectangle", bounding_box: { absolute: [4, 5, 28, 21] } },
      ] });
    }
    if (url.href === `${CDN}/base.png`) return new Response(new Uint8Array(basePng));
    if (url.href === `${CDN}/bottom.png` || url.href === `${CDN}/top.png`) {
      if (mode === "missing-layer" && url.href.endsWith("top.png")) return new Response(null, { status: 404 });
      const bytes = url.href.endsWith("top.png") && mode !== "wrong-size" ? topPng : layerPng;
      return new Response(new Uint8Array(bytes));
    }

    expect(url.origin).toBe("https://api.wiro.ai");
    if (url.pathname === `/v1/Run/${IMAGE_GENERATOR_LAYERIZE_MODEL.slice("wiro/".length)}`) {
      calls.submit += 1;
      if (!(init?.body instanceof FormData)) throw new Error("Expected a multipart request");
      expect(init.body.getAll("inputImage")).toHaveLength(1);
      const input = init.body.get("inputImage");
      if (!(input instanceof Blob)) throw new Error("Expected a source image");
      expect(input.type).toBe("image/png");
      expect(await sharp(Buffer.from(await input.arrayBuffer())).metadata()).toMatchObject({ width: 512, height: 512 });
      expect(init.body.get("maxLayers")).toBe(mode === "complete" ? "4" : "3");
      expect(init.body.get("resolution")).toBe("1k");
      expect(init.body.get("prompt")).toBe(mode === "complete" ? "Separate two rectangles" : null);
      return Response.json({ ...ACK, taskid: TASK_ID, socketaccesstoken: TOKEN });
    }
    expect(init?.body).toBe(JSON.stringify({ tasktoken: TOKEN }));
    if (url.pathname === "/v1/Task/Detail") {
      const [running] = await db().select().from(imageGeneratorRuns).where(and(
        eq(imageGeneratorRuns.ownerId, ownerId),
        eq(imageGeneratorRuns.modelSlug, IMAGE_GENERATOR_LAYERIZE_MODEL),
        eq(imageGeneratorRuns.status, "running"),
      )).limit(1);
      if (running) {
        runId ??= running.id;
        receiptBeforePoll.push(imageMeta(imageMeta(running.meta).wiroTasks)["1"] === TOKEN);
      }
      return Response.json({ ...ACK, tasklist: [{
        id: TASK_ID, status: "task_postprocess_end", pexit: "0",
        outputs: [
          { name: "top.png", url: `${CDN}/top.png`, contenttype: "image/png" },
          { name: "layers.json", url: `${CDN}/layers.json`, contenttype: "application/json" },
          { name: "base.png", url: `${CDN}/base.png`, contenttype: "image/png" },
          { name: "bottom.png", url: `${CDN}/bottom.png`, contenttype: "image/png" },
        ],
      }] });
    }
    expect(url.pathname).toBe("/v1/Task/InputOutputDelete");
    if (mode === "complete" && runId) {
      const { run } = await expectJson<{ run: ImageGeneratorRun }>(await readDetail(runId), 200);
      const manifest = run.layerize?.manifest;
      if (!manifest) throw new Error("Cleanup started before the manifest was published");
      const files = await Promise.all([manifest.baseImageId, ...manifest.layers.map(({ imageId }) => imageId)].map(viewImage));
      cleanupSawCompleteImport.push(files.every((response) => response.ok) && (await readManifest(runId)).ok);
    }
    calls.cleanup += 1;
    return Response.json(allowDelete ? ACK : { ...ACK, result: false });
  }));

  return { calls, cleanupSawCompleteImport, receiptBeforePoll, allowCleanup: () => { allowDelete = true; } };
}

async function startLayerize(prompt?: string, maxOutputs?: number) {
  const created = await imageGeneratorApi.runs.layerize({ sourceImageId: sourceId, prompt, maxOutputs });
  if (!created.ok) throw new Error(created.error.message);
  return created.data.run.id;
}

describe.skipIf(!ready)("Split into layers through the Image Generator", () => {
  it("publishes the full native image set before cleanup and keeps each file accessible", async () => {
    const provider = fixtureProvider("complete");
    const runId = await startLayerize("Separate two rectangles", 4);
    await vi.waitFor(() => expect(provider.calls.cleanup).toBe(1), { timeout: 10_000 });
    const { run } = await expectJson<{ run: ImageGeneratorRun }>(await readDetail(runId), 200);
    expect(run).toMatchObject({
      modelSlug: IMAGE_GENERATOR_LAYERIZE_MODEL,
      status: "succeeded",
      wiroCleanup: { pending: 1, held: 0 },
      inputs: { primary: [{ imageId: sourceId }] },
      layerize: {
        maxOutputs: 4,
        manifest: {
          canvas: { width: 512, height: 512 },
          layers: [
            { order: 1, x: 4, y: 5, width: 24, height: 16, name: "Bottom", description: "Synthetic rectangle" },
            { order: 2, x: 35, y: 42, width: 36, height: 24, name: "Top" },
          ],
        },
      },
    });
    const manifest = run.layerize?.manifest;
    if (!manifest) throw new Error("Expected a published layer manifest");
    expect(run.resultImageId).toBe(manifest.baseImageId);
    expect(JSON.stringify(run)).not.toContain(TOKEN);
    expect(JSON.stringify(run)).not.toContain(CDN);
    const download = await readManifest(runId);
    expect(download.headers.get("content-disposition")).toContain("attachment");
    expect(await expectJson<ImageGeneratorLayerizeManifest>(download, 200)).toEqual(manifest);

    const ids = [manifest.baseImageId, ...manifest.layers.map(({ imageId }) => imageId)];
    for (const [id, bytes] of [[manifest.baseImageId, basePng], ...manifest.layers.map(({ imageId, order }) =>
      [imageId, order === 1 ? layerPng : topPng] as const)] as const) {
      const response = await viewImage(id);
      expect(response.status).toBe(200);
      expect(response.headers.get("content-type")).toBe("image/png");
      expect(response.headers.get("content-disposition")).toContain(`${id}.png`);
      expect(Buffer.from(await response.arrayBuffer())).toEqual(bytes);
    }
    const foreign = await withAuthUser(authState, { id: otherId }, () =>
      Promise.all([readManifest(runId), ...ids.map(viewImage)]));
    expect(foreign.map(({ status }) => status)).toEqual([404, 404, 404, 404]);

    provider.allowCleanup();
    const firstLayer = manifest.layers[0];
    if (!firstLayer) throw new Error("Expected at least one layer");
    const [image] = await db().select().from(images).where(eq(images.id, firstLayer.imageId));
    if (!image) throw new Error("Expected a stored layer");
    const path = absoluteImagePath(image);
    await fs.rename(path, `${path}.held`);
    try {
      const held = await expectJson<{ run: ImageGeneratorRun }>(await retry(runId), 200);
      expect(held.run.wiroCleanup).toEqual({ pending: 1, held: 0 });
      expect(provider.calls.cleanup).toBe(1);
    } finally {
      await fs.rename(`${path}.held`, path);
    }
    await fs.writeFile(path, layerPng.subarray(0, 1));
    try {
      const held = await expectJson<{ run: ImageGeneratorRun }>(await retry(runId), 200);
      expect(held.run.wiroCleanup).toEqual({ pending: 1, held: 0 });
      expect(provider.calls.cleanup).toBe(1);
    } finally {
      await fs.writeFile(path, layerPng);
    }
    const cleaned = await expectJson<{ run: ImageGeneratorRun }>(await retry(runId), 200);
    expect(cleaned.run.wiroCleanup).toEqual({ pending: 0, held: 0 });
    expect(provider.calls).toEqual({ submit: 1, cleanup: 2 });
    expect(provider.cleanupSawCompleteImport).toEqual([true, true]);
    expect(provider.receiptBeforePoll).toEqual([true]);
    expect(await runImageGeneratorRun(runId, ownerId)).toMatchObject({ skipped: "succeeded" });
    expect(provider.calls).toEqual({ submit: 1, cleanup: 2 });

    expect((await deleteRun(apiRequest(`${RUNS}/${runId}`, { method: "DELETE" }), routeCtx({ runId }))).ok).toBe(true);
    for (const id of ids) expect((await viewImage(id)).status).toBe(404);
    expect(Buffer.from(await (await viewImage(sourceId)).arrayBuffer())).toEqual(original);
  }, 20_000);

  it.each(["missing-layer", "invalid-manifest", "wrong-size"] as const)("holds the Wiro task for a %s result", async (mode) => {
    const provider = fixtureProvider(mode);
    const runId = await startLayerize();
    await vi.waitFor(async () => {
      const { run } = await expectJson<{ run: ImageGeneratorRun }>(await readDetail(runId), 200);
      expect(run).toMatchObject({
        status: "failed",
        resultImageId: null,
        failureCode: "image_generator.layerize_output_invalid",
        wiroCleanup: { pending: 0, held: 1 },
        layerize: { manifest: null },
      });
    }, { timeout: 10_000 });
    expect(await db().select({ id: images.id }).from(images).where(and(
      eq(images.ownerId, ownerId),
      sql`${images.meta} ->> 'imageGeneratorRunId' = ${runId}`,
    ))).toEqual([]);
    expect((await readManifest(runId)).status).toBe(404);
    expect((await retry(runId)).status).toBe(200);
    expect(await runImageGeneratorRun(runId, ownerId)).toMatchObject({ skipped: "failed" });
    expect(provider.calls).toEqual({ submit: 1, cleanup: 0 });
    expect(provider.receiptBeforePoll).toEqual([true]);

    provider.allowCleanup();
    const discarded = await discardRun(apiRequest(`${RUNS}/${runId}/discard`, {
      body: { confirmed: true },
    }), routeCtx({ runId }));
    expect(discarded.status).toBe(200);
    expect(provider.calls.cleanup).toBe(1);
    expect((await readDetail(runId)).status).toBe(404);
  }, 20_000);

  it("refuses Layerize at the route and worker by default even when Wiro credentials are configured", async () => {
    const provider = fixtureProvider("complete", false);
    const response = await createLayerize(apiRequest(CREATE, { body: { sourceImageId: sourceId } }), routeCtx());
    expect(response.status).toBe(503);
    const pending = await createImageGeneratorLayerizeRun(ownerId, { sourceImageId: sourceId, maxOutputs: 3 });
    expect(await runImageGeneratorRun(pending.id, ownerId)).toMatchObject({
      status: "failed", failureCode: "image.endpoint_unconfigured",
    });
    expect(provider.calls).toEqual({ submit: 0, cleanup: 0 });
  });

  it("refuses an out-of-range output count, a foreign source, and an undersized source before Wiro submission", async () => {
    const provider = fixtureProvider("complete");
    const submit = (body: { sourceImageId: string; maxOutputs?: number }) =>
      createLayerize(apiRequest(CREATE, { body }), routeCtx());
    expect((await submit({ sourceImageId: sourceId, maxOutputs: 101 })).status).toBe(400);
    const foreign = await withAuthUser(authState, { id: otherId }, () => submit({ sourceImageId: sourceId }));
    expect(foreign.status).toBe(400);
    const created = await expectJson<{ run: ImageGeneratorRun }>(await submit({ sourceImageId: tinyId }), 201);
    await vi.waitFor(async () => {
      const { run } = await expectJson<{ run: ImageGeneratorRun }>(await readDetail(created.run.id), 200);
      expect(run).toMatchObject({ status: "failed", failureCode: "image_generator.layerize_source_invalid" });
    }, { timeout: 10_000 });
    expect(provider.calls).toEqual({ submit: 0, cleanup: 0 });
  }, 20_000);
});
