import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { INITIAL_REFERENCE_PROFILE, REFERENCE_MODEL_SLUG, referenceDefaultSlot } from "@/contracts/images/image-workflow-defaults";
import { allReferenceViews } from "@/contracts/images/reference-views";
import { db, imageModelProfiles, imageModels, imageReferenceViewDefaults } from "@/server/db";
import { resolveReferenceViewDefault } from "@/server/images/image-workflow-defaults";
import { resolveImageProfileForTask } from "@/server/images/model-profiles";
import { apiRequest, bindAuthUser, endTestPool, expectJson, probeIntegrationDb, purgeOwnerRows, routeCtx, seedTestUser } from "@/server/test-support";
import { GET, PATCH } from "./route";

const auth = vi.hoisted(() => ({
  user: { id: "", email: "", name: "Image defaults", role: "admin" as "admin" | "user" },
}));
vi.mock("@/server/auth", async () => (await import("@/server/test-support")).routeAuthModule(auth));

const ready = await probeIntegrationDb("image workflow defaults", "image_reference_view_defaults");
const path = "/api/admin/self/image-models/defaults";
let ownerId = "";
let modelEnabled: boolean | undefined;
const views = allReferenceViews();
const clothed = { angle: "front_full", wardrobe: "clothed" } as const;
const bare = { angle: "front_full", wardrobe: "bare" } as const;
const legacyId = "imgprfs5lvariantaaaaaaaa";

function patch(key: string, profileId: string | null) {
  return PATCH(apiRequest(path, { method: "PATCH", body: { key, profileId } }), routeCtx());
}
function read() {
  return GET(apiRequest(path), routeCtx());
}

beforeAll(async () => {
  if (!ready) return;
  const owner = await seedTestUser("image-workflow-defaults-admin", { role: "admin" });
  ownerId = owner.id;
  bindAuthUser(auth, owner);
  const [model] = await db().select({ enabled: imageModels.enabled }).from(imageModels).where(eq(imageModels.slug, REFERENCE_MODEL_SLUG));
  modelEnabled = model?.enabled;
});

afterEach(async () => {
  auth.user.role = "admin";
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  if (!ready) return;
  await db().delete(imageReferenceViewDefaults);
  if (modelEnabled !== undefined) await db().update(imageModels).set({ enabled: modelEnabled }).where(eq(imageModels.slug, REFERENCE_MODEL_SLUG));
});
afterAll(async () => {
  if (ownerId) await purgeOwnerRows([ownerId]);
  await endTestPool();
});

describe.runIf(ready)("image workflow defaults via the owner settings API", () => {
  it("rejects ordinary signed-in users before reading or writing defaults", async () => {
    auth.user.role = "user";
    expect((await read()).status).toBe(404);
    expect((await patch("reference", null)).status).toBe(404);
  });

  it("starts each angle and wardrobe on exact Wiro; persists overrides, rejects unsafe choices, and can inherit", async () => {
    vi.stubEnv("AI_FAKE", "1");
    vi.stubEnv("WIRO_API_KEY", "synthetic-wiro-key");
    vi.stubEnv("WIRO_SECRET", "synthetic-wiro-secret");
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      expect(String(input)).toBe("https://api.wiro.ai/v1/Tool/Detail");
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
    }));
    const originalVariant = await resolveImageProfileForTask("variant", null);
    type Payload = { defaults: { key: string; selection: string | null; effectiveLabel: string | null; problem: string | null }[] };
    const initial = await expectJson<Payload>(await read(), 200);
    expect(initial.defaults.find(({ key }) => key === "reference")).toMatchObject({ selection: INITIAL_REFERENCE_PROFILE, problem: null });
    for (const view of views) {
      expect((await resolveReferenceViewDefault(view)).profile?.model.slug).toBe(REFERENCE_MODEL_SLUG);
    }

    expect((await patch(referenceDefaultSlot(clothed), legacyId)).status).toBe(200);
    expect((await patch(referenceDefaultSlot(bare), legacyId)).status).toBe(400);
    expect((await patch("portrait", INITIAL_REFERENCE_PROFILE)).status).toBe(400);
    const reread = await expectJson<Payload>(await read(), 200);
    expect(reread.defaults.find(({ key }) => key === referenceDefaultSlot(clothed))?.selection).toBe(legacyId);
    expect((await resolveReferenceViewDefault(clothed)).profile?.profile.id).toBe(legacyId);
    expect((await resolveReferenceViewDefault(bare)).profile?.profile.id).toBe(INITIAL_REFERENCE_PROFILE);

    await db().update(imageModels).set({ enabled: false }).where(eq(imageModels.slug, REFERENCE_MODEL_SLUG));
    expect((await patch("reference", INITIAL_REFERENCE_PROFILE)).status).toBe(400);
    expect(await resolveReferenceViewDefault(bare)).toMatchObject({ profile: null, problem: expect.any(String) });
    expect((await patch(referenceDefaultSlot(clothed), null)).status).toBe(200);
    expect((await patch("reference", null)).status).toBe(200);
    expect((await resolveReferenceViewDefault(clothed)).profile?.profile.id).toBe(originalVariant?.profile.id);
    expect((await resolveImageProfileForTask("variant", null))?.profile.id).toBe(originalVariant?.profile.id);
  });

  it("changes the existing scene profile default without changing explicit selections", async () => {
    vi.stubEnv("AI_FAKE", "1");
    const [original, explicit] = await Promise.all([
      resolveImageProfileForTask("scene", null),
      resolveImageProfileForTask("scene", "imgprfs45sceneaaaaaaaaaa"),
    ]);
    expect(original?.profile.id).toBeTruthy();
    expect(explicit?.profile.id).toBe("imgprfs45sceneaaaaaaaaaa");
    expect(explicit?.profile.id).not.toBe(original?.profile.id);
    const oldId = original?.profile.id ?? "";
    const newId = explicit?.profile.id ?? "";
    const modelId = explicit?.model.id ?? "";
    try {
      expect((await patch("scene", newId)).status).toBe(200);
      expect((await resolveImageProfileForTask("scene", null))?.profile.id).toBe(newId);
      expect((await resolveImageProfileForTask("scene", oldId))?.profile.id).toBe(oldId);
      await db().update(imageModels).set({ enabled: false }).where(eq(imageModels.id, modelId));
      expect(await resolveImageProfileForTask("scene", null)).toBeNull();
    } finally {
      await db().update(imageModels).set({ enabled: true }).where(eq(imageModels.id, modelId));
      await db().update(imageModelProfiles).set({ isDefault: false }).where(eq(imageModelProfiles.id, newId));
      await db().update(imageModelProfiles).set({ isDefault: true }).where(eq(imageModelProfiles.id, oldId));
    }
  });
});
