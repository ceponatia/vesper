import { eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  GET as getWardrobe,
  PATCH as patchWardrobe,
} from "@/app/api/chats/[chatId]/participants/[characterId]/wardrobe/route";
import { POST as postScene } from "@/app/api/chats/[chatId]/scene/route";
import { garmentActorForCharacter, wornGarmentInstances } from "@/contracts";
import { resetRateLimits } from "@/server/api";
import { characterChatMessages, characters, db, jobs } from "@/server/db";
import {
  apiRequest,
  bindAuthUser,
  dropChatFixture,
  emptyChatFixture,
  expectJson,
  itemId,
  laneProbeProfile,
  newChat,
  probeIntegrationDb,
  routeCtx,
  seedChatFixture,
} from "@/server/test-support";
import { applySceneCastVisual, buildCharacterSceneContext, emptySceneSpec, resolveScenePlan } from "@/server/images";
import type { RenderCharacterSceneInput } from "./character-scene";

const auth = vi.hoisted(() => ({ user: { id: "", email: "", name: "Scene Wardrobe", role: "admin" as const } }));
const render = vi.hoisted(() => vi.fn<(input: RenderCharacterSceneInput) => Promise<string>>());
vi.mock("@/server/auth", async () => (await import("@/server/test-support")).routeAuthModule(auth));
vi.mock("@/server/images", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/server/images")>(),
  // The queue and its persisted cut are real; do not send a paid render.
  renderCharacterSceneImage: render,
}));

const ready = await probeIntegrationDb("chat-scene-wardrobe", "character_chat_state");
let fixture = emptyChatFixture();

beforeAll(async () => {
  if (!ready) return;
  fixture = await seedChatFixture({
    slug: "scene-wardrobe",
    garments: [
      { slug: "top", name: "Olive tank top", coverage: ["torso"] },
      { slug: "jeans", name: "Boot Cut Jeans", coverage: ["pelvis"] },
      { slug: "socks", name: "Comfy white socks", coverage: ["feet"] },
    ],
    outfits: [{ id: "everyday", name: "Everyday", items: ["top", "jeans", "socks"] }],
  });
  bindAuthUser(auth, { id: fixture.userId, email: "scene-wardrobe@example.test" });
  await db().update(characters).set({
    profile: laneProbeProfile({ outfits: fixture.profile.outfits }),
  }).where(eq(characters.id, fixture.characterId));
});

beforeEach(() => {
  resetRateLimits();
  render.mockReset().mockResolvedValue("simulated-scene-image");
});

afterAll(async () => {
  await dropChatFixture(fixture);
});

describe.runIf(ready)("saved chat wardrobe → fresh scene image job", () => {
  it.each([true, false])("does not restore any removed garments (tank top kept: %s)", async (keepTop) => {
    const { chatId } = await newChat(fixture);
    const characterId = fixture.characterId;
    const url = `/api/chats/${chatId}/participants/${characterId}/wardrobe`;
    const ctx = routeCtx({ chatId, characterId });
    const wornItemIds = keepTop ? [itemId(fixture, "top")] : [];
    await db().insert(characterChatMessages).values({
      chatId, role: "assistant", content: "Wren is sitting upright, wearing jeans and white socks.",
    });

    await expectJson(await patchWardrobe(apiRequest(url, { method: "PATCH", body: { wornItemIds } }), ctx), 200);
    const reloaded = await expectJson<{ wornItemIds: string[]; outfitPresetId: string }>(
      await getWardrobe(apiRequest(url), ctx), 200,
    );
    expect(reloaded.wornItemIds).toEqual(wornItemIds);
    // The default preset still lists the removed items. It is not the outfit.
    expect(reloaded.outfitPresetId).toBe("everyday");

    const { jobId } = await expectJson<{ jobId: string }>(
      await postScene(apiRequest(`/api/chats/${chatId}/scene`, { body: {} }), routeCtx({ chatId })), 202,
    );
    await vi.waitFor(async () => {
      const [job] = await db().select({ status: jobs.status }).from(jobs).where(eq(jobs.id, jobId));
      expect(job?.status).toBe("done");
    });
    const queued = render.mock.calls[0]?.[0];
    const member = queued?.cast[0];
    const shadow = queued?.subjectVisuals?.get(characterId);
    if (!queued || !member || !shadow?.garments) throw new Error("no committed scene cut was queued");
    expect(wornGarmentInstances(shadow.garments.store, garmentActorForCharacter(characterId))
      .map((instance) => instance.definitionId)).toEqual(wornItemIds);
    expect(shadow.garments.store.instances.filter((instance) =>
      instance.definitionId === itemId(fixture, "jeans") || instance.definitionId === itemId(fixture, "socks"))
      .map((instance) => instance.locus.kind)).toEqual(["wardrobe", "wardrobe"]);
    expect(member.wardrobeAuthority).toEqual({
      status: "known", description: keepTop ? expect.stringMatching(/tank top/i) : "",
    });
    expect(member.exposure?.feet).toBe("bare");
    expect(member.exposure?.torso).toBe(keepTop ? "covered" : "bare");

    const context = buildCharacterSceneContext({
      cast: queued.cast, room: "bedroom", recentChat: queued.recentChat ?? [],
    });
    const plan = resolveScenePlan({
      ...emptySceneSpec(), focalCharacter: member.name,
      pose: "sitting upright; wearing jeans and white socks",
      setting: "sneakers beside the bed",
    }, context);
    expect(plan.focal?.pose).toBe("sitting upright");
    expect(plan.setting).toContain("sneakers beside the bed");

    const cuts = applySceneCastVisual({ plan, members: [{ member, shadow }] });
    expect(cuts.refusal).toBeNull();
    const digest = cuts.visuals[0]?.digest;
    if (!digest) throw new Error("committed cut did not produce a visual digest");
    const visibleWardrobe = [...digest.mandatoryFacts, ...digest.optionalFacts]
      .filter((fact) => fact.segmentKind === "wardrobe").map((fact) => fact.value);
    expect(visibleWardrobe).toEqual(keepTop ? [expect.objectContaining({ name: "Olive tank top" })] : []);
  });
});
