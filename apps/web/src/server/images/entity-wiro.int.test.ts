import sharp from "sharp";
import { and, eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { resetRateLimits } from "@/server/api";
import { REFERENCE_MODEL_SLUG } from "@/contracts/images/image-workflow-defaults";
import {
  apiRequest, bindAuthUser, endTestPool, expectApiError, expectJson, probeIntegrationDb, purgeOwnerRows,
  routeCtx, seedTestUser, testPngBuffer, testPngDataUrl, withTempDataRoot, type TempDataRoot,
} from "@/server/test-support";
import { POST as createProfile } from "../../app/api/admin/self/image-models/[modelId]/profiles/route";
import { PATCH as setDefault } from "../../app/api/admin/self/image-models/defaults/route";
import { GET as readItemImage, POST as generateItem } from "../../app/api/items/[id]/image/route";
import { POST as uploadReference, DELETE as removeReference } from "../../app/api/items/[id]/image/reference/route";
import { POST as bulkItems } from "../../app/api/items/images/route";
import { db, imageModelProfiles, imageModels, imageProviderTasks, images, items, jobs } from "../db";
import { readImageBytes } from "./asset-storage";
import { purgeRetiredFailedRows } from "./asset-maintenance";
import { loadImageCatalog } from "./image-model-catalog";
import { loadImageModelProfiles } from "./model-profiles";

const auth = vi.hoisted(() => ({ user: { id: "", email: "", name: "Entity image admin", role: "admin" as const } }));
vi.mock("@/server/auth", async () => (await import("@/server/test-support")).routeAuthModule(auth));

const ready = await probeIntegrationDb("Entity Wiro", "image_provider_tasks");
const token = "private-entity-fixture-token";
const providerId = "31415926";
const file = "https://cdn.wiro.ai/synthetic-entity.png";
let ownerId = "";
let temp: TempDataRoot | undefined;

beforeAll(async () => {
  if (!ready) return;
  temp = await withTempDataRoot("vesper-entity-wiro");
  const owner = await seedTestUser("entity-wiro", { role: "admin" });
  ownerId = owner.id;
  bindAuthUser(auth, owner);
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

afterAll(async () => {
  if (ownerId) {
    await db().delete(imageProviderTasks).where(eq(imageProviderTasks.ownerId, ownerId));
    await purgeOwnerRows([ownerId]);
  }
  await temp?.cleanup();
  await endTestPool();
});

describe.runIf(ready)("Wiro item image from Settings through the library", () => {
  it("recovers the original paid result and publishes it before cleanup; ambiguity fences a repeat after switching defaults", async () => {
    vi.stubEnv("OPENROUTER_API_KEY", "unused-entity-key");
    vi.stubEnv("REPLICATE_API_TOKEN", "unused-replicate-fixture-key");
    vi.stubEnv("AI_FAKE", undefined);
    vi.stubEnv("WIRO_API_KEY", "synthetic-wiro-key");
    vi.stubEnv("WIRO_SECRET", "synthetic-wiro-secret");
    const [item] = await db().insert(items).values({
      ownerId, name: "Display compass", kind: "object", description: "A brass compass",
    }).returning();
    if (!item) throw new Error("Expected a fixture item");
    const png = await testPngBuffer(96, 96);
    let submits = 0;
    let deletes = 0;
    let allowDownload = false;
    let ambiguous = false;
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith("/Tool/Detail")) {
        const body = JSON.parse(String(init?.body)) as { slugowner: string; slugproject: string };
        const matches = `wiro/${body.slugowner}/${body.slugproject}` === REFERENCE_MODEL_SLUG;
        return Response.json({ result: matches, errors: [], tool: matches ? [{
          ...body, parameters: [{ items: [
            { id: "prompt", type: "textarea", required: true },
            { id: "inputImage", type: "combinefileinput", maxFiles: 10 },
            { id: "width", type: "integer", min: 240, max: 4096, defaultvalue: 1024 },
            { id: "height", type: "integer", min: 240, max: 4096, defaultvalue: 1024 },
          ] }],
        }] : [] });
      }
      if (url === `https://api.wiro.ai/v1/Run/${REFERENCE_MODEL_SLUG.slice("wiro/".length)}`) {
        submits += 1;
        if (typeof init?.body !== "string") throw new Error("Expected Wiro text-only JSON input");
        const payload = JSON.parse(init.body) as Record<string, unknown>;
        expect(payload).toMatchObject({ prompt: expect.stringMatching(/compass/i), width: expect.any(Number), height: expect.any(Number) });
        expect(payload).not.toHaveProperty("inputImage");
        return ambiguous ? new Response(null, { status: 503 }) :
          Response.json({ result: true, errors: [], taskid: providerId, socketaccesstoken: token });
      }
      if (url.endsWith("/Task/Detail") || url.endsWith("/Task/InputOutputDelete")) {
        expect(JSON.parse(String(init?.body))).toEqual({ tasktoken: token });
        const [receipt] = await db().select().from(imageProviderTasks)
          .where(and(eq(imageProviderTasks.ownerId, ownerId), eq(imageProviderTasks.taskId, providerId)));
        if (!receipt) throw new Error("Wiro receipt must exist before polling or cleanup");
        expect(receipt.token).toBe(token);
        if (url.endsWith("/Task/InputOutputDelete")) {
          const [row] = await db().select().from(images).where(eq(images.id, receipt.imageId));
          const [entity] = await db().select({ imageId: items.imageId }).from(items).where(eq(items.id, item.id));
          expect(row?.status).toBe("ready");
          expect(receipt.importedImageId).toBe(receipt.imageId);
          expect(entity?.imageId).toBe(receipt.imageId);
          expect(row && await readImageBytes(row)).not.toBeNull();
          deletes += 1;
          return Response.json({ result: true, errors: [] });
        }
        return Response.json({ result: true, errors: [], tasklist: [{
          id: providerId, status: "task_postprocess_end", pexit: 0, outputs: [{ url: file, contenttype: "image/png" }],
        }] });
      }
      if (url === file) return allowDownload
        ? new Response(new Uint8Array(png)) : new Response(null, { status: 503 });
      throw new Error("Unexpected request in synthetic Wiro entity provider");
    }));

    const model = (await loadImageCatalog()).find(({ slug }) => slug === REFERENCE_MODEL_SLUG);
    if (!model) throw new Error("Expected the seeded advanced Wiro endpoint");
    const oldDefault = (await loadImageModelProfiles()).find(({ task, enabled, isDefault }) => task === "item" && enabled && isDefault);
    if (!oldDefault) throw new Error("Expected the current item default");
    const path = `/api/admin/self/image-models/${encodeURIComponent(model.id)}/profiles`;
    const added = await expectJson<{ profile: { id: string } }>(await createProfile(apiRequest(path, {
      method: "POST",
      body: { key: "item-standard", label: "Synthetic Wiro item", task: "item", operation: "generate",
        promptStrategy: "text_to_image_description" },
    }), routeCtx({ modelId: model.id })), 201);
    const profileId = added.profile.id;
    const choose = (id: string) => setDefault(apiRequest("/api/admin/self/image-models/defaults", {
      method: "PATCH", body: { key: "item", profileId: id },
    }), routeCtx());
    const itemImagePath = `/api/items/${item.id}/image`;
    const generate = async () => {
      const job = await expectJson<{ jobId: string }>(await generateItem(apiRequest(itemImagePath, {
        method: "POST", body: {},
      }), routeCtx({ id: item.id })), 202);
      await vi.waitFor(async () => {
        const [record] = await db().select({ status: jobs.status }).from(jobs).where(eq(jobs.id, job.jobId));
        expect(record?.status).toBe("done");
      }, { timeout: 8_000, interval: 25 });
      return (await expectJson<{ image: { id: string; status: string; meta: unknown } }>(
        await readItemImage(apiRequest(itemImagePath), routeCtx({ id: item.id })),
        200,
      )).image;
    };
    try {
      await expectJson(await choose(profileId), 200);
      const failed = await generate();
      expect(failed.status).toBe("failed");
      expect(JSON.stringify(failed.meta)).not.toMatch(/private-entity-fixture-token|31415926|synthetic-entity\.png/);
      expect(submits).toBe(1);
      expect(deletes).toBe(0);

      allowDownload = true;
      expect(await generate()).toMatchObject({ id: failed.id, status: "ready" });
      expect(submits).toBe(1);
      expect(deletes).toBe(1);

      ambiguous = true;
      const held = await generate();
      expect(held.status).toBe("failed");
      await expectJson(await choose(oldDefault.id), 200);
      expect(await generate()).toMatchObject({ id: held.id, status: "failed" });
      expect(submits).toBe(2);
      expect(deletes).toBe(1);
    } finally {
      await db().delete(imageModelProfiles).where(eq(imageModelProfiles.id, profileId));
      await db().update(imageModelProfiles).set({ isDefault: true }).where(eq(imageModelProfiles.id, oldDefault.id));
    }
  }, 35_000);
  it("requires the selected photo on the wire and preserves the library image through failures or source edits", async () => {
    resetRateLimits();
    vi.stubEnv("OPENROUTER_API_KEY", "unused-entity-key");
    vi.stubEnv("REPLICATE_API_TOKEN", "unused-replicate-fixture-key");
    vi.stubEnv("AI_FAKE", undefined);
    vi.stubEnv("WIRO_API_KEY", "synthetic-wiro-key");
    vi.stubEnv("WIRO_SECRET", "synthetic-wiro-secret");
    const [item, bulk] = await db().insert(items).values([
      { ownerId, name: "Striped jacket", kind: "clothing", description: "A blue jacket with gold stripes" },
      { ownerId, name: "Canvas container", kind: "container" },
    ]).returning();
    if (!item || !bulk) throw new Error("Expected fixture items");
    const source = async (itemId: string, width: number, expectedImageId: string | null = null) =>
      (await expectJson<{ referenceImageId: string }>(await uploadReference(apiRequest(
        `/api/items/${itemId}/image/reference`,
        { method: "POST", body: { dataUrl: await testPngDataUrl(width, 71), expectedImageId } },
      ), routeCtx({ id: itemId })), 201)).referenceImageId;
    const start = (referenceImageId: string | null) => generateItem(apiRequest(`/api/items/${item.id}/image`, {
      method: "POST", body: { expectedReferenceImageId: referenceImageId },
    }), routeCtx({ id: item.id }));
    const current = async (id = item.id) => {
      const [row] = await db().select({ imageId: items.imageId }).from(items).where(eq(items.id, id));
      return row?.imageId;
    };
    const completed = async (jobId: string) => {
      await vi.waitFor(async () => {
        const [job] = await db().select({ status: jobs.status }).from(jobs).where(eq(jobs.id, jobId));
        expect(job?.status).toBe("done");
      }, { timeout: 8_000, interval: 25 });
      const [job] = await db().select({ payload: jobs.payload }).from(jobs).where(eq(jobs.id, jobId));
      return job?.payload;
    };
    const png = await testPngBuffer(96, 96);
    const asks: Array<{ prompt: string; width: number | undefined }> = [];
    const taskModes = new Map<string, { id: string; fail: boolean }>();
    const cleaned: string[] = [];
    const gate = Promise.withResolvers<void>();
    let holdEdit = true;
    let fail = false;
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith("/Tool/Detail")) {
        const body = JSON.parse(String(init?.body)) as { slugowner: string; slugproject: string };
        return Response.json({ result: true, errors: [], tool: [{
          ...body, parameters: [{ items: [
            { id: "prompt", type: "textarea", required: true },
            { id: "inputImage", type: "combinefileinput", maxFiles: 10 },
            { id: "width", type: "integer", min: 240, max: 4096, defaultvalue: 1024 },
            { id: "height", type: "integer", min: 240, max: 4096, defaultvalue: 1024 },
          ] }],
        }] });
      }
      if (url === `https://api.wiro.ai/v1/Run/${REFERENCE_MODEL_SLUG.slice("wiro/".length)}`) {
        if (init?.body instanceof FormData) {
          const ref = init.body.get("inputImage");
          if (!ref || typeof ref === "string") throw new Error("Expected a photo file input");
          expect(init.body.getAll("inputImage")).toHaveLength(1);
          const { width } = await sharp(Buffer.from(await ref.arrayBuffer())).metadata();
          asks.push({ prompt: String(init.body.get("prompt")), width });
          if (holdEdit) await gate.promise;
        } else {
          const payload = JSON.parse(String(init?.body)) as { prompt: string; inputImage?: unknown };
          expect(payload).not.toHaveProperty("inputImage");
          asks.push({ prompt: payload.prompt, width: undefined });
        }
        const id = String(48150000 + asks.length);
        const taskToken = `synthetic-item-reference-${id}`;
        taskModes.set(taskToken, { id, fail });
        return Response.json({ result: true, errors: [], taskid: id, socketaccesstoken: taskToken });
      }
      if (url.endsWith("/Task/Detail") || url.endsWith("/Task/InputOutputDelete")) {
        const { tasktoken } = JSON.parse(String(init?.body)) as { tasktoken: string };
        const task = taskModes.get(tasktoken);
        if (!task) throw new Error("Unknown synthetic task");
        if (url.endsWith("/Task/InputOutputDelete")) {
          const [receipt] = await db().select().from(imageProviderTasks)
            .where(and(eq(imageProviderTasks.ownerId, ownerId), eq(imageProviderTasks.taskId, task.id)));
          if (!receipt) throw new Error("Expected a persisted synthetic receipt");
          const [image] = await db().select().from(images).where(eq(images.id, receipt.imageId));
          if (!image?.entityId) throw new Error("Expected a linked output");
          expect(receipt.importedImageId).toBe(image.id);
          expect(await current(image.entityId)).toBe(image.id);
          expect(await readImageBytes(image)).not.toBeNull();
          cleaned.push(task.id);
          return Response.json({ result: true, errors: [] });
        }
        return Response.json({ result: true, errors: [], tasklist: [{
          id: task.id, status: "task_postprocess_end", pexit: task.fail ? 1 : 0, outputs: [{ url: file, contenttype: "image/png" }],
        }] });
      }
      if (url === file) return new Response(new Uint8Array(png));
      throw new Error(`Unexpected synthetic provider request: ${url}`);
    }));

    const model = (await loadImageCatalog()).find(({ slug }) => slug === REFERENCE_MODEL_SLUG);
    const oldDefault = (await loadImageModelProfiles()).find(({ task, enabled, isDefault }) => task === "item" && enabled && isDefault);
    if (!model || !oldDefault) throw new Error("Expected source-seeded item profiles");
    const [oldModel] = await db().select().from(imageModels).where(eq(imageModels.id, oldDefault.imageModelId));
    if (!oldModel) throw new Error("Expected the original model");
    const path = `/api/admin/self/image-models/${encodeURIComponent(model.id)}/profiles`;
    const setup = await expectJson<{ profile: { id: string } }>(await createProfile(apiRequest(path, {
      method: "POST", body: { key: "item-standard", label: "Synthetic Wiro reference item", task: "item",
        operation: "generate", promptStrategy: "text_to_image_description" },
    }), routeCtx({ modelId: model.id })), 201);
    const profileId = setup.profile.id;
    const choose = (id: string) => setDefault(apiRequest("/api/admin/self/image-models/defaults", {
      method: "PATCH", body: { key: "item", profileId: id },
    }), routeCtx());
    try {
      const firstRef = await source(item.id, 94);
      await db().update(imageModels).set({ canEdit: false }).where(eq(imageModels.id, oldModel.id));
      expect(await expectApiError(await start(firstRef), 409, "item_reference_unsupported")).toMatchObject({
        message: expect.stringContaining("Item Art"),
      });
      expect(asks).toHaveLength(0);
      await expectJson(await choose(profileId), 200);

      const first = await expectJson<{ jobId: string }>(await start(firstRef), 202);
      await vi.waitFor(() => expect(asks).toHaveLength(1), { timeout: 8_000, interval: 25 });
      expect(asks[0]).toMatchObject({ width: 94 });
      expect(asks[0]?.prompt).toMatch(/striped jacket/i);
      expect(asks[0]?.prompt).toMatch(/proportions, colors, pattern/);
      expect(asks[0]?.prompt).toMatch(/exclude any people/i);
      const nextRef = await source(item.id, 103, firstRef);
      await expectApiError(await start(nextRef), 409, "item_image_busy");
      const statusPath = `/api/items/${item.id}/image?jobId=${first.jobId}`;
      expect(await expectJson(await readItemImage(apiRequest(statusPath), routeCtx({ id: item.id })), 200))
        .toMatchObject({ job: { status: "pending" } });
      gate.resolve();
      holdEdit = false;
      const completedFirst = await completed(first.jobId);
      const installed = await current();
      expect(typeof installed).toBe("string");
      expect(completedFirst).toMatchObject({ imageId: installed });
      expect(await expectJson(await readItemImage(apiRequest(statusPath), routeCtx({ id: item.id })), 200))
        .toMatchObject({ job: { status: "ready" } });
      expect(cleaned).toHaveLength(1);
      if (!installed) throw new Error("Expected the generated library image");
      const [saved] = await db().select().from(images).where(eq(images.id, installed));
      expect(saved).toMatchObject({ kind: "entity", sourceImageId: firstRef, status: "ready" });
      const [storedNext] = await db().select().from(images).where(eq(images.id, nextRef));
      expect(storedNext?.kind).toBe("item_reference");
      if (!storedNext) throw new Error("Expected the replacement source to remain installed");

      fail = true;
      const second = await expectJson<{ jobId: string }>(await start(nextRef), 202);
      await completed(second.jobId);
      const attempted = await expectJson<{ image: { status: string }; referenceImageId: string }>(
        await readItemImage(apiRequest(`/api/items/${item.id}/image`), routeCtx({ id: item.id })), 200,
      );
      expect(attempted).toMatchObject({ image: { status: "failed" }, referenceImageId: nextRef });
      expect(asks[1]).toMatchObject({ width: 103 });
      expect(await current()).toBe(installed);
      expect(cleaned).toHaveLength(1);

      const removePath = `/api/items/${item.id}/image/reference?imageId=${nextRef}`;
      await expectJson(await removeReference(apiRequest(removePath, { method: "DELETE" }), routeCtx({ id: item.id })), 200);
      expect(await current()).toBe(installed);
      await expectApiError(await start(nextRef), 409, "item_reference_changed");

      fail = false;
      const textOnly = await expectJson<{ jobId: string }>(await start(null), 202);
      await completed(textOnly.jobId);
      expect(asks[2]).toEqual({ prompt: expect.stringMatching(/striped jacket/i), width: undefined });
      const bulkRef = await source(bulk.id, 123);
      const batch = await expectJson<{ jobId: string; queued: number }>(
        await bulkItems(apiRequest("/api/items/images", { method: "POST", body: { ids: [bulk.id] } }), routeCtx()), 202,
      );
      expect(batch.queued).toBe(1);
      await completed(batch.jobId);
      expect(asks[3]).toEqual({ prompt: expect.stringMatching(/canvas container/i), width: undefined });
      const [remaining] = await db().select().from(images).where(eq(images.id, bulkRef));
      expect(remaining?.kind).toBe("item_reference");
      expect(typeof await current(bulk.id)).toBe("string");

      // A selected row whose file disappeared is unreadable, not a text-only request.
      await db().update(images).set({ status: "failed" }).where(eq(images.id, bulkRef));
      expect(await purgeRetiredFailedRows([bulkRef], ownerId)).toEqual([]);
      await expectApiError(await generateItem(apiRequest(`/api/items/${bulk.id}/image`, {
        method: "POST", body: { expectedReferenceImageId: bulkRef },
      }), routeCtx({ id: bulk.id })), 409, "item_reference_unavailable");
      expect(asks).toHaveLength(4);
    } finally {
      gate.resolve();
      await db().delete(imageModelProfiles).where(eq(imageModelProfiles.id, profileId));
      await db().update(imageModelProfiles).set({ isDefault: true }).where(eq(imageModelProfiles.id, oldDefault.id));
      await db().update(imageModels).set({ canEdit: oldModel.canEdit }).where(eq(imageModels.id, oldModel.id));
    }
  }, 55_000);
});
