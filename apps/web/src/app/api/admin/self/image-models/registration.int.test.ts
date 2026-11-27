import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { CIVITAI_QWEN_IMAGE_21_SLUG } from "@vesper/image-system/catalog";
import type { ImageRegistrationPreview } from "@/contracts/images/image-model-registration";
import type { ImageCatalogModel } from "@/contracts/images/image-model-catalog";
import { resetReplicateRuntimeForTesting } from "@/server/ai";
import { db, imageModels } from "@/server/db";
import { apiRequest, bindAuthUser, endTestPool, expectJson, probeIntegrationDb, purgeOwnerRows, routeCtx, seedTestUser } from "@/server/test-support";
import { GET, POST } from "./route";

const auth = vi.hoisted(() => ({
  user: { id: "", email: "", name: "Registration admin", role: "admin" as const },
}));
vi.mock("@/server/auth", async () => (await import("@/server/test-support")).routeAuthModule(auth));

const ready = await probeIntegrationDb("image-model registration routes", "image_models");
const route = "/api/admin/self/image-models";
const replicate = "registration-fixture/new-model";
const version = "a".repeat(64);
const wiro = "wiro/registration-fixture/new-image-model";
const civitaiFixtureBackupSlug = "registration-fixture/saved-civitai-qwen";
const createdSlugs = [`${replicate}:${version}`, wiro];
let ownerId = "";

beforeAll(async () => {
  if (!ready) return;
  const owner = await seedTestUser("image-model-registration-admin", { role: "admin" });
  ownerId = owner.id;
  bindAuthUser(auth, owner);
});

afterEach(async () => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  resetReplicateRuntimeForTesting();
  if (!ready) return;
  for (const slug of createdSlugs) await db().delete(imageModels).where(eq(imageModels.slug, slug));
});

afterAll(async () => {
  if (ownerId) await purgeOwnerRows([ownerId]);
  await endTestPool();
});

async function check(provider: string, identifier: string) {
  return (await expectJson<{ candidate: ImageRegistrationPreview }>(
    await post({ action: "inspect", provider, identifier }), 200,
  )).candidate;
}

async function post(body: unknown) {
  return POST(apiRequest(route, { method: "POST", body }), routeCtx());
}

function registration(provider: string, identifier: string, candidate: ImageRegistrationPreview, overrides = {}) {
  return {
    action: "register", provider, identifier, expectedSlug: candidate.slug, expectedVersionId: candidate.versionId,
    label: "Owner display name", workflows: ["generator"], ...overrides,
  };
}

async function reloadGeneratorList() {
  return (await expectJson<{ models: ImageCatalogModel[] }>(
    await GET(apiRequest(route, { query: { surface: "imageGenerator" } }), routeCtx()), 200,
  )).models;
}

function mockWiro(extraFields: unknown[] = [], categories = ["image-generation", "image-editing"]) {
  vi.stubEnv("WIRO_API_KEY", "synthetic-wiro-key");
  vi.stubEnv("WIRO_SECRET", "synthetic-wiro-secret");
  const onlyDetails = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    expect(String(input)).toBe("https://api.wiro.ai/v1/Tool/Detail");
    const body = JSON.parse(String(init?.body)) as { slugowner: string; slugproject: string };
    const isFixture = body.slugowner === "registration-fixture";
    return Response.json({
      result: isFixture,
      errors: [],
      tool: isFixture ? [{
        slugowner: body.slugowner,
        slugproject: body.slugproject,
        categories,
        parameters: [{ items: [
          { id: "prompt", type: "textarea", required: true },
          { id: "inputImage", type: "combinefileinput", required: false, maxFiles: 2 },
          ...extraFields,
        ] }],
      }] : [],
    });
  });
  vi.stubGlobal("fetch", onlyDetails);
  return onlyDetails;
}

describe.runIf(ready)("provider-aware image model Add", () => {
  it("checks a community Replicate schema, auto-pins its revision, and rejects the pinned alias as a duplicate", async () => {
    vi.stubEnv("REPLICATE_API_TOKEN", "synthetic-replicate-key");
    const metadata = { components: { schemas: {
      Input: { properties: { prompt: { type: "string" } }, required: ["prompt"] },
      Output: { type: "array", items: { type: "string", format: "uri" } },
    } } };
    const getOnly = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      expect(String(input)).toBe(`https://api.replicate.com/v1/models/${replicate}`);
      expect(init?.method ?? "GET").toBe("GET");
      return Response.json({ is_official: false, latest_version: { id: version, openapi_schema: metadata } });
    });
    vi.stubGlobal("fetch", getOnly);
    const candidate = await check("replicate", replicate);
    expect(candidate).toMatchObject({ slug: `${replicate}:${version}`, versionId: version, workflows: ["generator"] });
    const { model } = await expectJson<{ model: ImageCatalogModel }>(await post(registration("replicate", replicate, candidate)), 201);
    expect(model).toMatchObject({ description: "Owner display name", workflows: { generator: null } });
    expect((await reloadGeneratorList()).find((entry) => entry.id === model.id)).toMatchObject({ slug: candidate.slug });
    expect((await post({ action: "inspect", provider: "replicate", identifier: candidate.slug })).status).toBe(409);
    expect(getOnly).toHaveBeenCalledTimes(2);
  });

  it("registers a new compatible Wiro endpoint, reads it once in the Generator list with the same ID, and blocks unsupported workflows", async () => {
    const details = mockWiro();
    const candidate = await check("wiro", wiro.split("/").slice(1).join("/"));
    expect(candidate).toMatchObject({ slug: wiro, versionId: null, workflows: ["generator"], canGenerate: true, canEdit: true });
    expect((await post(registration("wiro", wiro, candidate, { workflows: ["pinnedLab"] }))).status).toBe(400);
    const { model } = await expectJson<{ model: ImageCatalogModel }>(await post(registration("wiro", wiro, candidate)), 201);
    const list = await reloadGeneratorList();
    expect(list.filter((entry) => entry.slug === wiro)).toEqual([expect.objectContaining({
      id: model.id, description: "Owner display name", forImageGenerator: true, probedVersionId: null,
      workflows: expect.objectContaining({ generator: null, pinnedLab: expect.any(String), portrait: expect.any(String) }),
    })]);
    expect((await post({ action: "inspect", provider: "wiro", identifier: wiro })).status).toBe(409);
    expect(details).toHaveBeenCalled();
  });

  it("rejects provider-known Wiro inputs the transport cannot send, invalid IDs, retired paths, and missing credentials", async () => {
    const details = mockWiro([{ id: "requiredMask", type: "combinefileinput", required: true }]);
    expect((await post({ action: "inspect", provider: "wiro", identifier: wiro })).status).toBe(400);
    expect((await post({ action: "inspect", provider: "wiro", identifier: "wiro/../../not-a-tool" })).status).toBe(400);
    expect((await post({ action: "inspect", provider: "replicate", identifier: "civitai/qwen-image-2.1" })).status).toBe(400);
    expect((await post({ action: "inspect", provider: "civitai", identifier: "99999999" })).status).toBe(400);
    expect(details).toHaveBeenCalledTimes(1);
    vi.stubEnv("WIRO_API_KEY", "");
    expect((await post({ action: "inspect", provider: "wiro", identifier: wiro })).status).toBe(503);
    expect(details).toHaveBeenCalledTimes(1);
  });

  it("registers a supported Civitai hosted binding through what-if only and preserves duplicate identity across aliases", async () => {
    const [prior] = await db().select({ id: imageModels.id }).from(imageModels).where(eq(imageModels.slug, CIVITAI_QWEN_IMAGE_21_SLUG));
    // Test the missing-row path without deleting or changing the original ID and its profiles.
    if (prior) await db().update(imageModels).set({ slug: civitaiFixtureBackupSlug }).where(eq(imageModels.id, prior.id));
    try {
      vi.stubEnv("CIVITAI_API_TOKEN", "synthetic-civitai-key");
      const whatIfOnly = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        expect(String(input)).toBe("https://orchestration.civitai.com/v2/consumer/workflows?whatif=true&wait=0");
        expect(init?.method).toBe("POST");
        const body = JSON.parse(String(init?.body)) as { steps: unknown[] };
        return Response.json({ id: "synthetic-whatif", status: "succeeded", steps: body.steps });
      });
      vi.stubGlobal("fetch", whatIfOnly);
      const candidate = await check("civitai", CIVITAI_QWEN_IMAGE_21_SLUG);
      expect(candidate).toMatchObject({ versionId: "3352534", workflows: ["generator", "pinnedLab"] });
      const { model } = await expectJson<{ model: ImageCatalogModel }>(await post(registration("civitai", "3352534", candidate)), 201);
      expect((await reloadGeneratorList()).find((entry) => entry.id === model.id)).toMatchObject({
        slug: CIVITAI_QWEN_IMAGE_21_SLUG, workflows: { generator: null },
      });
      expect((await post({ action: "inspect", provider: "civitai", identifier: "3352534" })).status).toBe(409);
      expect(whatIfOnly).toHaveBeenCalledTimes(2);
    } finally {
      await db().delete(imageModels).where(eq(imageModels.slug, CIVITAI_QWEN_IMAGE_21_SLUG));
      if (prior) await db().update(imageModels).set({ slug: CIVITAI_QWEN_IMAGE_21_SLUG }).where(eq(imageModels.id, prior.id));
    }
  });
});
