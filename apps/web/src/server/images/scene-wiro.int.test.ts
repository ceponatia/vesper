import { and, eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { REFERENCE_MODEL_SLUG } from "@/contracts/images/image-workflow-defaults";
import {
  apiRequest, bindAuthUser, endTestPool, expectJson, laneProbeCastSceneRender,
  probeIntegrationDb, purgeOwnerRows, routeCtx, seedTestUser, testPngBuffer,
  withTempDataRoot, type TempDataRoot,
} from "@/server/test-support";
import { GET as picker } from "../../app/api/image-profiles/route";
import { POST as addProfile } from "../../app/api/admin/self/image-models/[modelId]/profiles/route";
import { PATCH as editProfile } from "../../app/api/admin/self/image-models/[modelId]/profiles/[profileId]/route";
import { PATCH as setDefault } from "../../app/api/admin/self/image-models/defaults/route";
import { db, imageModelProfiles, imageModels, imageProviderTasks, images } from "../db";
import { imageMeta, readImageBytes } from "./asset-storage";
import { describeCatalogModel, loadImageCatalog } from "./image-model-catalog";
import { WIRO_OUTPUT_OFFER_KEY } from "./image-provider-tasks";
import { recoverImageOutput } from "./image-output-recovery";
import { loadImageModelProfiles, resolveImageProfileForTask } from "./model-profiles";
import { renderResolvedScene, SCENE_SUBMISSION_UNCONFIRMED_META_KEY } from "./scene";

const auth = vi.hoisted(() => ({
  user: { id: "", email: "", name: "Scene settings", role: "admin" as const },
}));
vi.mock("@/server/auth", async () => (await import("@/server/test-support")).routeAuthModule(auth));

const ready = await probeIntegrationDb("Scene Wiro", "image_provider_tasks");
const profileBase = `/api/admin/self/image-models/${encodeURIComponent(REFERENCE_MODEL_SLUG)}/profiles`;
const taskId = "98765432";
const token = "private-scene-wiro-receipt";
const fileUrl = "https://cdn.wiro.ai/synthetic-scene.png";
let ownerId = "";
let temp: TempDataRoot | undefined;

beforeAll(async () => {
  if (!ready) return;
  temp = await withTempDataRoot("vesper-scene-wiro");
  const owner = await seedTestUser("scene-wiro", { role: "admin" });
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

describe.runIf(ready)("Wiro scene profiles and tracked renders", () => {
  it("adds a distinct Scene profile, uses its exact endpoint, and never resubmits a recoverable or uncertain scene", async () => {
    vi.stubEnv("OPENROUTER_API_KEY", "unused-synthetic-key");
    vi.stubEnv("AI_FAKE", undefined);
    vi.stubEnv("WIRO_API_KEY", "synthetic-wiro-key");
    vi.stubEnv("WIRO_SECRET", "synthetic-wiro-secret");

    const png = await testPngBuffer(96, 128);
    let submits = 0;
    let polls = 0;
    let deletes = 0;
    let allowDownload = false;
    let ambiguous = false;
    let receiptImageId = "";
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === "https://api.wiro.ai/v1/Tool/Detail") {
        const body = JSON.parse(String(init?.body)) as { slugowner: string; slugproject: string };
        const matches = `wiro/${body.slugowner}/${body.slugproject}` === REFERENCE_MODEL_SLUG;
        return Response.json({ result: matches, errors: [], tool: matches ? [{
          ...body,
          parameters: [{ items: [
            { id: "prompt", type: "textarea", required: true },
            { id: "inputImage", type: "combinefileinput", maxFiles: 10 },
            { id: "width", type: "integer", min: 240, max: 4096, defaultvalue: 1024 },
            { id: "height", type: "integer", min: 240, max: 4096, defaultvalue: 1024 },
          ] }],
        }] : [] });
      }
      if (url === `https://api.wiro.ai/v1/Run/${REFERENCE_MODEL_SLUG.slice("wiro/".length)}`) {
        submits += 1;
        expect(init?.body).toBeInstanceOf(FormData);
        if (init?.body instanceof FormData) expect(init.body.getAll("inputImage")).toHaveLength(2);
        return ambiguous ? new Response(null, { status: 503 }) :
          Response.json({ result: true, errors: [], taskid: taskId, socketaccesstoken: token });
      }
      if (url.endsWith("/Task/Detail") || url.endsWith("/Task/InputOutputDelete")) {
        expect(JSON.parse(String(init?.body))).toEqual({ tasktoken: token });
        const [receipt] = await db().select().from(imageProviderTasks)
          .where(and(eq(imageProviderTasks.ownerId, ownerId), eq(imageProviderTasks.taskId, taskId)));
        expect(receipt).toMatchObject({ token, provider: "wiro" });
        receiptImageId = receipt?.imageId ?? "";
        if (url.endsWith("/Task/InputOutputDelete")) {
          const [row] = await db().select().from(images).where(eq(images.id, receiptImageId));
          expect(row?.status).toBe("ready");
          expect(row?.anchorMessageId).toBe("fixture-scene-anchor");
          expect(row && await readImageBytes(row)).not.toBeNull();
          deletes += 1;
          return Response.json({ result: true, errors: [] });
        }
        polls += 1;
        return Response.json({ result: true, errors: [], tasklist: [{
          id: taskId, status: "task_postprocess_end", pexit: 0, outputs: [{ url: fileUrl, contenttype: "image/png" }],
        }] });
      }
      if (url === fileUrl) return allowDownload
        ? new Response(new Uint8Array(png)) : new Response(null, { status: 503 });
      throw new Error("Unexpected request in the synthetic scene provider");
    }));

    const model = (await loadImageCatalog()).find(({ slug }) => slug === REFERENCE_MODEL_SLUG);
    if (!model) throw new Error("Expected the built-in Wiro endpoint");
    const oldProfiles = (await loadImageModelProfiles()).filter(({ imageModelId }) => imageModelId === model.id);
    expect(describeCatalogModel(model, oldProfiles).availableWiroProfileTasks).toContain("scene");
    expect(describeCatalogModel(model, oldProfiles).workflows.scene).toMatch(/profile/i);
    const request = { key: "scene-standard", label: "Wiro Scene", task: "scene", operation: "edit", promptStrategy: "instruction_edit" };
    const add = (body: unknown) => addProfile(apiRequest(profileBase, { method: "POST", body }), routeCtx({ modelId: model.id }));
    await expectJson(await add({ ...request, key: "chat-look", task: "chat_look" }), 400);
    const variant = oldProfiles.find(({ task }) => task === "variant");
    if (!variant) throw new Error("Expected the existing Wiro variant");
    await expectJson(await editProfile(apiRequest(`${profileBase}/${variant.id}`, {
      method: "PATCH", body: { task: "scene" },
    }), routeCtx({ modelId: model.id, profileId: variant.id })), 400);
    const oldDefault = (await loadImageModelProfiles()).find(({ task, isDefault }) => task === "scene" && isDefault);
    const created = await expectJson<{ profile: { id: string } }>(await add(request), 201);
    const profileId = created.profile.id;
    try {
      const pick = (stored = "") => picker(apiRequest("/api/image-profiles", { query: { task: "scene", stored } }), routeCtx());
      const listed = await expectJson<{ profiles: { id: string }[] }>(await pick(), 200);
      expect(listed.profiles.map(({ id }) => id)).toContain(profileId);
      expect((await loadImageModelProfiles()).filter(({ id }) => oldProfiles.some((profile) => profile.id === id))
        .sort((a, b) => a.id.localeCompare(b.id))).toEqual(oldProfiles.slice().sort((a, b) => a.id.localeCompare(b.id)));
      if (oldDefault) expect((await loadImageModelProfiles()).find(({ id }) => id === oldDefault.id)?.isDefault).toBe(true);
      await expectJson(await setDefault(apiRequest("/api/admin/self/image-models/defaults", {
        method: "PATCH", body: { key: "scene", profileId },
      }), routeCtx()), 200);

      const selected = await resolveImageProfileForTask("scene", null);
      if (!selected) throw new Error("New scene default did not resolve");
      expect(selected.model.slug).toBe(REFERENCE_MODEL_SLUG);
      const scene = laneProbeCastSceneRender();
      const render = () => renderResolvedScene({
        ...scene, mode: "multi", profile: selected,
        referenceBuffers: new Map(scene.references.map(({ imageId }) => [imageId ?? "", png])),
        linkage: { ownerId, anchorMessageId: "fixture-scene-anchor" }, logResult: vi.fn(),
      });
      const imageId = await render();
      expect(receiptImageId).toBe(imageId);
      expect(submits).toBe(1);
      expect(polls).toBe(1);
      expect(deletes).toBe(0);
      const [failed] = await db().select().from(images).where(eq(images.id, imageId));
      expect(failed?.status).toBe("failed");
      expect(imageMeta(failed?.meta)[WIRO_OUTPUT_OFFER_KEY]).toBe(true);
      expect(JSON.stringify(failed?.meta)).not.toMatch(/private-scene-wiro-receipt|98765432|synthetic-scene\.png/);

      allowDownload = true;
      expect((await recoverImageOutput({ imageId, ownerId })).status).toBe("recovered");
      expect(submits).toBe(1);
      expect(deletes).toBe(1);

      ambiguous = true;
      const ambiguousId = await render();
      expect(submits).toBe(2);
      const [unconfirmed] = await db().select().from(images).where(eq(images.id, ambiguousId));
      expect(imageMeta(unconfirmed?.meta)[SCENE_SUBMISSION_UNCONFIRMED_META_KEY]).toBe(true);

      await expectJson(await editProfile(apiRequest(`${profileBase}/${profileId}`, {
        method: "PATCH", body: { enabled: false },
      }), routeCtx({ modelId: model.id, profileId })), 200);
      expect(await resolveImageProfileForTask("scene", null)).toBeNull();
      expect(await expectJson(await pick(), 200)).toMatchObject({ resolved: null });
      await expectJson(await editProfile(apiRequest(`${profileBase}/${profileId}`, {
        method: "PATCH", body: { enabled: true },
      }), routeCtx({ modelId: model.id, profileId })), 200);

      await db().update(imageModels).set({ enabled: false }).where(eq(imageModels.id, model.id));
      expect(await resolveImageProfileForTask("scene", null)).toBeNull();
      expect(await resolveImageProfileForTask("scene", profileId)).toBeNull();
      expect(await expectJson(await pick(), 200)).toMatchObject({ resolved: null });
      expect(submits).toBe(2);
    } finally {
      await db().update(imageModels).set({ enabled: model.enabled }).where(eq(imageModels.id, model.id));
      await db().delete(imageModelProfiles).where(eq(imageModelProfiles.id, profileId));
      if (oldDefault) await db().update(imageModelProfiles).set({ isDefault: true }).where(eq(imageModelProfiles.id, oldDefault.id));
    }
  });
});
