import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { WIRO_SEEDREAM_55_MODELS } from "@vesper/image-system/catalog";
import { endTestPool, probeIntegrationDb, purgeOwnerRows, seedTestUser, testPngBuffer, withTempDataRoot, type TempDataRoot } from "@/server/test-support";
import { db, imageModels, imageProviderTasks, images } from "../db";
import { imageMeta, readImageBytes } from "./asset-storage";
import { runImagePipeline } from "./assets";
import { describeCatalogModel, loadImageCatalog } from "./image-model-catalog";
import { cleanupImageProviderTasks, WIRO_OUTPUT_OFFER_KEY } from "./image-provider-tasks";
import { recoverImageOutput } from "./image-output-recovery";
import { loadImageModelProfiles, resolveImageProfileForTask } from "./model-profiles";
import { runAvatarImage, runPortraitEdit } from "./portrait-image-system";

const ready = await probeIntegrationDb("portrait Wiro", "image_provider_tasks");
const slug = WIRO_SEEDREAM_55_MODELS.find(({ binding }) => binding === "advanced")?.slug ?? "";
const taskToken = "private-wiro-receipt";
const taskId = "12345678";
const fileUrl = "https://cdn.wiro.ai/synthetic-portrait.png";
let ownerId = "";
let temp: TempDataRoot | undefined;

beforeAll(async () => {
  if (!ready) return;
  temp = await withTempDataRoot("vesper-portrait-wiro");
  ownerId = (await seedTestUser("portrait-wiro")).id;
});

afterEach(async () => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  if (ready && ownerId) await db().delete(imageProviderTasks).where(eq(imageProviderTasks.ownerId, ownerId));
});

afterAll(async () => {
  if (ownerId) await purgeOwnerRows([ownerId]);
  await temp?.cleanup();
  await endTestPool();
});

describe.runIf(ready)("Wiro portraits use the model catalog and private receipt lifecycle", () => {
  it("selects the same enabled endpoint the catalog offers; imports, retries cleanup and recovers without submitting again", async () => {
    vi.stubEnv("WIRO_API_KEY", "synthetic-wiro-key");
    vi.stubEnv("WIRO_SECRET", "synthetic-wiro-secret");
    const png = await testPngBuffer(48, 64);
    let downloadFails = false;
    let cleanupFails = true;
    let ambiguousSubmission = false;
    let submitted = 0;
    let cleaned = 0;
    let currentId: string | undefined;
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith("/Tool/Detail")) {
        const body = JSON.parse(String(init?.body)) as { slugowner: string; slugproject: string };
        const matches = `wiro/${body.slugowner}/${body.slugproject}` === slug;
        return Response.json({
          result: matches, errors: [],
          tool: matches ? [{
            ...body,
            parameters: [{ items: [
              { id: "prompt", type: "textarea", required: true },
              { id: "inputImage", type: "combinefileinput", maxFiles: 10 },
              { id: "width", type: "integer", min: 240, max: 4096, defaultvalue: 1024 },
              { id: "height", type: "integer", min: 240, max: 4096, defaultvalue: 1024 },
            ] }],
          }] : [],
        });
      }
      if (url.endsWith(`/Run/${slug.slice("wiro/".length)}`)) {
        submitted += 1;
        if (submitted === 1) expect(init?.body).toEqual(expect.any(String));
        else {
          expect(init?.body).toBeInstanceOf(FormData);
          if (init?.body instanceof FormData) expect(init.body.getAll("inputImage")).toHaveLength(1);
        }
        if (ambiguousSubmission) return new Response(null, { status: 503 });
        return Response.json({ result: true, errors: [], taskid: taskId, socketaccesstoken: taskToken });
      }
      if (url.endsWith("/Task/Detail") || url.endsWith("/Task/InputOutputDelete")) {
        expect(JSON.parse(String(init?.body))).toEqual({ tasktoken: taskToken });
        if (!currentId) throw new Error("A task must belong to a pending portrait asset");
        const [task] = await db().select().from(imageProviderTasks).where(eq(imageProviderTasks.imageId, currentId));
        expect(task).toMatchObject({ taskId, token: taskToken, imageId: currentId, ownerId });
        if (url.endsWith("InputOutputDelete")) {
          const [row] = await db().select().from(images).where(eq(images.id, currentId));
          expect(row?.status).toBe("ready");
          expect(row && await readImageBytes(row)).not.toBeNull();
          cleaned += 1;
          return Response.json({ result: !cleanupFails, errors: [] });
        }
        return Response.json({
          result: true, errors: [],
          tasklist: [{ id: taskId, status: "task_postprocess_end", pexit: 0, outputs: [{ url: fileUrl, contenttype: "image/png" }] }],
        });
      }
      if (url === fileUrl) {
        return downloadFails ? new Response(null, { status: 503 }) : new Response(new Uint8Array(png));
      }
      throw new Error("Unexpected synthetic provider URL");
    }));

    const [catalog, profiles] = await Promise.all([loadImageCatalog(), loadImageModelProfiles()]);
    const model = catalog.find((entry) => entry.slug === slug);
    if (!model) throw new Error("Missing seeded catalog model");
    expect(describeCatalogModel(model, profiles).workflows).toMatchObject({
      portrait: null,
      variant: null,
      scene: "Requires a compatible enabled task profile",
      pinnedLab: "Requires an immutable provider revision",
    });
    const portrait = await resolveImageProfileForTask("portrait", model.id);
    const variant = await resolveImageProfileForTask("variant", model.id);
    if (!portrait || !variant) throw new Error("Missing eligible Wiro task profile");
    expect(portrait.model.id).toBe(model.id);
    expect(variant.model.id).toBe(model.id);
    expect((await resolveImageProfileForTask("portrait", null))?.model.id).not.toBe(model.id);

    const originalEnabled = model.enabled;
    await db().update(imageModels).set({ enabled: false }).where(eq(imageModels.id, model.id));
    try {
      expect(await resolveImageProfileForTask("portrait", model.id)).toBeNull();
    } finally {
      await db().update(imageModels).set({ enabled: originalEnabled }).where(eq(imageModels.id, model.id));
    }
    expect(submitted).toBe(0);

    const rendered = await runImagePipeline({
      asset: { kind: "avatar", ownerId, prompt: "A synthetic portrait" },
      produce: async ({ id }) => {
        currentId = id;
        const result = await runAvatarImage({ runId: id, prompt: "A synthetic portrait", profile: portrait });
        const output = result.ok ? result.artifacts[0] : null;
        return output
          ? { ok: true, image: Buffer.from(output.bytes), meta: { runReport: result.report } }
          : { ok: false, error: "Expected a generated portrait" };
      },
    });
    expect(rendered.status).toBe("ready");
    expect(cleaned).toBe(1);
    cleanupFails = false;
    await cleanupImageProviderTasks(rendered.imageId);
    expect(cleaned).toBe(2);
    expect(await db().select().from(imageProviderTasks).where(eq(imageProviderTasks.imageId, rendered.imageId))).toEqual([]);

    downloadFails = true;
    const failed = await runImagePipeline({
      asset: { kind: "portrait_variant", ownerId, prompt: "Turn slightly to the left" },
      produce: ({ id }) => {
        currentId = id;
        return runPortraitEdit({
          runId: id, prompt: "Turn slightly to the left", profile: variant,
          references: [{ role: "identity", required: true, buffer: png }],
        });
      },
    });
    expect(failed.status).toBe("failed");
    expect(cleaned).toBe(2);
    const [row] = await db().select().from(images).where(eq(images.id, failed.imageId));
    expect(imageMeta(row?.meta)[WIRO_OUTPUT_OFFER_KEY]).toBe(true);
    expect(JSON.stringify(row?.meta)).not.toContain(taskToken);
    expect(JSON.stringify(row?.meta)).not.toContain(taskId);
    expect(JSON.stringify(row?.meta)).not.toContain(fileUrl);
    downloadFails = false;
    expect((await recoverImageOutput({ imageId: failed.imageId, ownerId })).status).toBe("recovered");
    expect(submitted).toBe(2);
    expect(cleaned).toBe(3);

    const reference = await runImagePipeline({
      asset: { kind: "reference_view", ownerId, prompt: "Turn the synthetic subject" },
      produce: ({ id }) => {
        currentId = id;
        return runPortraitEdit({
          runId: id, prompt: "Turn the synthetic subject", profile: variant,
          references: [{ role: "identity", required: true, buffer: png }],
        });
      },
    });
    expect(reference.status).toBe("ready");
    await cleanupImageProviderTasks(reference.imageId);
    expect(cleaned).toBe(3); // A stored view is not yet linked to the sheet.

    ambiguousSubmission = true;
    const ambiguous = await runImagePipeline({
      asset: { kind: "portrait_variant", ownerId, prompt: "Turn the synthetic subject" },
      produce: async ({ id }) => {
        const request = {
          runId: id, prompt: "Turn the synthetic subject", profile: variant,
          references: [{ role: "identity" as const, required: true, buffer: png }],
        };
        const first = await runPortraitEdit(request);
        expect(first).toMatchObject({ ok: false, meta: { runReport: { submission: { state: "unknown" } } } });
        expect(await runPortraitEdit(request)).toMatchObject({ ok: false });
        return first;
      },
    });
    expect(ambiguous.status).toBe("failed");
    expect((await recoverImageOutput({ imageId: ambiguous.imageId, ownerId })).status).toBe("ineligible");
    expect(submitted).toBe(4);
    expect(cleaned).toBe(3);
  });
});
