import { submitDurableStorytellerRelocation, runSimChatExchange, previewSimVisualState, applyWorldCharacterImport, previewWorldCharacterImport, loadWorldPrimary } from "@/server/engine";
import { and, asc, eq, inArray } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { characterProfileSchema } from "@/contracts/world/profile";
import { characterChatMessages, characterChats, characters, db, simItemHoldings, simWorlds } from "@/server/db";
import {
  apiRequest,
  bindAuthUser,
  drainStream,
  endTestPool,
  expectJson,
  probeIntegrationDb,
  purgeOwnerRows,
  routeCtx,
  seedTestUser,
} from "@/server/test-support";
import { GET as chatGet, POST as chatSend } from "../chats/[chatId]/route";
import { GET as listWorlds, POST as provisionWorld } from "./route";

const authState = vi.hoisted(() => ({
  user: { id: "", email: "", name: "World copy test", role: "user" as const },
}));
vi.mock("@/server/auth", async () => (await import("@/server/test-support")).routeAuthModule(authState));

const narrativeCalls = vi.hoisted(() => [] as { code: string; text: string }[]);

// Observe the assembled provider request and keep the configured AI_FAKE implementation.
vi.mock("@/server/ai", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/server/ai")>();
  return {
    ...actual,
    generateCheckedBounded: (
      input: Parameters<typeof actual.generateCheckedBounded>[0],
      bound: Parameters<typeof actual.generateCheckedBounded>[1],
    ) => {
      if (input.code === "sim.narrator" || input.code === "sim.narrator.solo") {
        narrativeCalls.push({ code: input.code, text: [input.system, input.prompt].join("\n") });
      }
      return actual.generateCheckedBounded(input, bound);
    },
  };
});

const ready = await probeIntegrationDb("world-character-play.int.test", "world_character_revisions");
const originalName = "Tarin";
const originalVoice = "Uses precise nautical terms.";
const editedVoice = "Speaks in clipped clauses.";
const originalProfile = characterProfileSchema.parse({
  creationBrief: "An observant navigator.",
  age: "35",
  bio: "Charted the Copper Cove shoals.",
  personality: "Steady and methodical.",
  voice: originalVoice,
  voiceAnchors: { cadence: "Keeps an even cadence." },
  attributes: [{ id: "nose.shape", value: "crooked", source: "manual" }],
  tags: ["navigator"],
  playerRelationship: { familiarity: "close", regard: "warm", history: "They sailed together last winter." },
});
const editedName = "Tarin Gold";
const editedProfile = characterProfileSchema.parse({
  ...originalProfile,
  bio: "Lived among the towers of Argent Peak.",
  voice: editedVoice,
  attributes: [{ id: "nose.shape", value: "straight", source: "manual" }],
});

type CreatedWorld = { id: string; worldId: string; branchId: string };
let userId = "";
let sourceId = "";
const worlds = new Set<string>();

beforeAll(async () => {
  if (!ready) return;
  const user = await seedTestUser("world-character-play");
  bindAuthUser(authState, user);
  userId = user.id;
  const [source] = await db()
    .insert(characters).values({ ownerId: userId, name: originalName, profile: originalProfile })
    .returning({ id: characters.id });
  if (!source) throw new Error("Expected a Library character");
  sourceId = source.id;
});

afterAll(async () => {
  if (ready && userId) {
    if (worlds.size) await db().delete(simWorlds).where(inArray(simWorlds.id, [...worlds]));
    await purgeOwnerRows([userId]);
  }
  await endTestPool();
});

async function provision(requestId: string) {
  const world = await expectJson<CreatedWorld>(
    await provisionWorld(apiRequest("/api/successor-chats", { body: { characterId: sourceId, requestId } }), routeCtx()),
    201,
  );
  worlds.add(world.worldId);
  return world;
}

async function transcript(chatId: string) {
  return db().select({
    id: characterChatMessages.id,
    role: characterChatMessages.role,
    content: characterChatMessages.content,
    speakerWorldActorId: characterChatMessages.speakerWorldActorId,
    speakerCharacterId: characterChatMessages.speakerCharacterId,
  }).from(characterChatMessages).where(eq(characterChatMessages.chatId, chatId)).orderBy(asc(characterChatMessages.id));
}

async function send(world: CreatedWorld, message: string, code: string) {
  const from = narrativeCalls.length;
  const response = await chatSend(
    apiRequest(`/api/chats/${world.id}`, { body: { kind: "send", content: message } }),
    routeCtx({ chatId: world.id }),
  );
  expect(response.status).toBe(200);
  expect((await drainStream(response)).replace(/\u200B/g, "").trim()).not.toBe("");
  const calls = narrativeCalls.slice(from);
  expect(calls.length).toBeGreaterThan(0);
  expect(new Set(calls.map((call) => call.code))).toEqual(new Set([code]));
  return calls.map((call) => call.text).join("\n");
}

async function expectDisplayedCopy(world: CreatedWorld, actorId: string, presence: "present" | "away") {
  const { character, roster } = await expectJson<{
    character: { id: string; name: string };
    roster: { characterId: string; name: string; presence: string }[];
  }>(await chatGet(apiRequest(`/api/chats/${world.id}`), routeCtx({ chatId: world.id })));
  expect(character).toMatchObject({ id: actorId, name: originalName });
  expect(roster).toEqual([expect.objectContaining({ characterId: actorId, name: originalName, presence })]);

  const [mapping] = await db().select({ playerActorId: characterChats.simPlayerActorId })
    .from(characterChats).where(eq(characterChats.id, world.id));
  if (!mapping?.playerActorId) throw new Error("Expected the world player actor");
  const visual = await previewSimVisualState({
    chatId: world.id,
    branchId: world.branchId,
    playerActorId: mapping.playerActorId,
    primaryActorId: actorId,
  });
  expect(visual.subjects).toContain(actorId);
  expect(visual.features).toEqual(expect.arrayContaining([
    expect.objectContaining({
      kindId: "appearance.attribute",
      value: expect.objectContaining({ text: expect.stringMatching(/crooked nose/i) }),
    }),
  ]));
}

async function keepsakeHolder(world: CreatedWorld) {
  const [item] = await db().select({ actorId: simItemHoldings.actorId }).from(simItemHoldings)
    .where(and(eq(simItemHoldings.branchId, world.branchId), eq(simItemHoldings.itemId, `${world.worldId}-item-keepsake`)));
  return item?.actorId;
}

describe.runIf(ready)("World character copies in play", () => {
  it("isolates each world's persisted character, display, shared and solo prompts, and past cuts", async () => {
    const a = await provision("world-a");
    const b = await provision("world-b");
    const [copyA, copyB] = await Promise.all([loadWorldPrimary(a.id), loadWorldPrimary(b.id)]);
    if (!copyA || !copyB) throw new Error("Expected both world character copies");
    expect(copyA.id).not.toBe(copyB.id);
    for (const copy of [copyA, copyB]) {
      expect(copy.id).not.toBe(sourceId);
      expect(copy.name).toBe(originalName);
      expect(copy.profile).toEqual(originalProfile);
    }

    await db().update(characters).set({ name: editedName, profile: editedProfile }).where(eq(characters.id, sourceId));
    expect(await provision("world-a")).toEqual(a);
    expect(await loadWorldPrimary(a.id)).toEqual(copyA);
    expect(await loadWorldPrimary(b.id)).toEqual(copyB);

    // Keep A co-present. Relocate B's primary before its first scene so B exercises the solo renderer.
    const relocation = await submitDurableStorytellerRelocation({
      id: `${b.branchId}-relocate`,
      branchId: b.branchId,
      expectedVersion: 0,
      idempotencyKey: `${b.branchId}-relocate`,
      principal: { kind: "storyteller", principalId: userId, controlledActorIds: [] },
      submittedAtWallClock: new Date().toISOString(),
      correlationId: `${b.branchId}-test`,
      type: "storyteller_relocate_actor",
      schemaVersion: 1,
      payload: { actorId: copyB.id, destinationZoneId: `${b.worldId}-zone-square`, reason: "solo narration test" },
    }, { admitAtLockedVersion: true });
    expect(relocation.status).toBe("accepted");

    await expectDisplayedCopy(a, copyA.id, "present");
    await expectDisplayedCopy(b, copyB.id, "away");
    const { chats } = await expectJson<{ chats: { id: string; characterName: string }[] }>(
      await listWorlds(apiRequest("/api/successor-chats"), routeCtx()),
    );
    expect(chats).toEqual(expect.arrayContaining([a, b].map((world) =>
      expect.objectContaining({ id: world.id, characterName: originalName }),
    )));

    const sharedBefore = await send(a, "I hand her the keepsake.", "sim.narrator");
    expect(await keepsakeHolder(a)).toBe(copyA.id);
    const soloBefore = await send(b, "I watch the clouds from home.", "sim.narrator.solo");
    for (const prompt of [sharedBefore, soloBefore]) {
      expect(prompt).toContain(originalProfile.bio);
      expect(prompt).toContain(originalVoice);
      expect(prompt).not.toContain(editedName);
      expect(prompt).not.toContain(editedProfile.bio);
      expect(prompt).not.toContain(editedVoice);
    }
    const historyA = await transcript(a.id);
    const historyB = await transcript(b.id);
    for (const [actorId, history] of [[copyA.id, historyA], [copyB.id, historyB]] as const) {
      expect(history).toEqual(expect.arrayContaining([
        expect.objectContaining({ role: "assistant", speakerWorldActorId: actorId, speakerCharacterId: null }),
        expect.objectContaining({ role: "user" }),
      ]));
    }

    const preview = await previewWorldCharacterImport({ chatId: a.id, ownerId: userId });
    if (preview?.status !== "ready") throw new Error("Expected the import preview");
    expect(preview.actorId).toBe(copyA.id);
    expect(await applyWorldCharacterImport({
      chatId: a.id,
      ownerId: userId,
      actorId: preview.actorId,
      previewToken: preview.previewToken,
      fields: ["voice"],
      requestId: crypto.randomUUID(),
    })).toMatchObject({ status: "applied" });
    expect(await loadWorldPrimary(a.id)).toMatchObject({
      id: copyA.id,
      name: originalName,
      profile: { ...originalProfile, voice: editedVoice },
    });
    expect(await loadWorldPrimary(b.id)).toEqual(copyB);
    expect(await transcript(a.id)).toEqual(historyA);
    expect(await transcript(b.id)).toEqual(historyB);
    expect(await keepsakeHolder(a)).toBe(copyA.id);
    const [source] = await db().select({ name: characters.name, profile: characters.profile })
      .from(characters).where(eq(characters.id, sourceId));
    expect(source).toEqual({ name: editedName, profile: editedProfile });

    const retakeStart = narrativeCalls.length;
    const retake = await runSimChatExchange({ mode: "retake", chatId: a.id, userId });
    expect(retake.ok).toBe(true);
    const retakePrompt = narrativeCalls.slice(retakeStart).map(({ text }) => text).join("\n");
    expect(retakePrompt).toContain(originalVoice);
    expect(retakePrompt).not.toContain(editedVoice);

    const sharedAfter = await send(a, "I wait for a reply.", "sim.narrator");
    expect(sharedAfter).toContain(editedVoice);
    expect(sharedAfter).toContain(originalProfile.bio);
    expect(sharedAfter).not.toContain(editedProfile.bio);
    const soloAfter = await send(b, "I listen for the wind.", "sim.narrator.solo");
    expect(soloAfter).toContain(originalVoice);
    expect(soloAfter).not.toContain(editedVoice);
  }, 60_000);
});
