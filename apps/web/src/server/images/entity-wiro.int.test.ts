import { and, eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { REFERENCE_MODEL_SLUG } from "@/contracts/images/image-workflow-defaults";
import {
  apiRequest, bindAuthUser, endTestPool, expectJson, probeIntegrationDb, purgeOwnerRows,
  routeCtx, seedTestUser, testPngBuffer, withTempDataRoot, type TempDataRoot,
} from "@/server/test-support";
import { POST as createProfile } from "../../app/api/admin/self/image-models/[modelId]/profiles/route";
import { PATCH as setDefault } from "../../app/api/admin/self/image-models/defaults/route";
import { GET as readItemImage, POST as generateItem } from "../../app/api/items/[id]/image/route";
import { db, imageModelProfiles, imageProviderTasks, images, items, jobs } from "../db";
import { readImageBytes } from "./asset-storage";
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
});
