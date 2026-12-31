import { and, asc, eq, inArray, sql } from "drizzle-orm";
import { afterAll, describe, expect, it, vi } from "vitest";
import type {
  ApplyWorldCharacterImport,
  WorldCharacterImportPreview,
  WorldCharacterImportValues,
} from "@/contracts/world/character-import";
import { characterProfileSchema } from "@/contracts/world/profile";
import { newId } from "@/lib/ids";
import {
  characterChats, characterChatState, characters, chatParticipants, db, simRelationshipLedger, simWorlds,
  worldCharacterRevisions, worldChatMembers,
} from "@/server/db";
import { forkBranch, readDurableBranchState, rebuildDurableBranchProjection } from "@/server/engine";
import {
  apiRequest, bindAuthUser, endTestPool, expectApiError, expectJson, probeIntegrationDb,
  purgeOwnerRows, routeCtx, seedTestUser,
} from "@/server/test-support";
import { GET as readState } from "../../../chats/[chatId]/state/route";
import { POST as provisionWorld } from "../../route";
import { GET as readProfile } from "../character-profile/route";
import { GET as previewImport, POST as confirmImport } from "./route";

const authState = vi.hoisted(() => ({
  user: { id: "", email: "", name: "World import test", role: "user" as const },
}));
vi.mock("@/server/auth", async () => (await import("@/server/test-support")).routeAuthModule(authState));

const ready = await probeIntegrationDb("world-character-import.int.test", "world_character_revisions");
const ownerIds: string[] = [];
const worldIds: string[] = [];

afterAll(async () => {
  if (ready) {
    if (worldIds.length > 0) await db().delete(simWorlds).where(inArray(simWorlds.id, worldIds));
    if (ownerIds.length > 0) await purgeOwnerRows(ownerIds);
  }
  await endTestPool();
});

describe.runIf(ready)("World character import API", () => {
  it("authorizes the world actor and applies a selected revision once", async () => {
    const owner = await seedTestUser("world-import-owner");
    ownerIds.push(owner.id);
    const stranger = await seedTestUser("world-import-stranger");
    ownerIds.push(stranger.id);
    bindAuthUser(authState, owner);
    const original = characterProfileSchema.parse({
      bio: "Keeps the city archive.",
      voice: "Speaks slowly.",
      playerRelationship: { familiarity: "close", regard: "warm", history: "Worked together for years." },
    });
    const [character] = await db().insert(characters)
      .values({ ownerId: owner.id, name: "Iris", profile: original })
      .returning({ id: characters.id });
    if (!character) throw new Error("Expected a Library source character.");
    const world = await expectJson<{ id: string; worldId: string; branchId: string }>(
      await provisionWorld(apiRequest("/api/successor-chats", {
        body: { characterId: character.id, requestId: "create-character-import-world" },
      }), routeCtx()),
      201,
    );
    worldIds.push(world.worldId);

    const revisions = () => db().select().from(worldCharacterRevisions)
      .where(eq(worldCharacterRevisions.branchId, world.branchId)).orderBy(asc(worldCharacterRevisions.sequence));
    const [founding] = await revisions();
    if (!founding) throw new Error("Expected a founding world character copy.");
    const actorId = founding.actorId;
    const ctx = routeCtx({ chatId: world.id });
    const profilePath = `/api/successor-chats/${world.id}/character-profile`;
    const importPath = `/api/successor-chats/${world.id}/character-import`;
    const profile = (target = actorId) => readProfile(apiRequest(profilePath, { query: { actorId: target } }), ctx);
    const preview = (target = actorId) => previewImport(apiRequest(importPath, { query: { actorId: target } }), ctx);
    const apply = (body: ApplyWorldCharacterImport) => confirmImport(apiRequest(importPath, { body }), ctx);

    const stateScope = and(eq(characterChatState.chatId, world.id), eq(characterChatState.characterId, actorId));
    const stateRows = () => db().select().from(characterChatState).where(stateScope);
    expect(await stateRows()).toEqual([]);

    const initialLedger = await db().select().from(simRelationshipLedger)
      .where(eq(simRelationshipLedger.branchId, world.branchId)).orderBy(asc(simRelationshipLedger.entryId));
    expect(initialLedger.some((entry) => entry.kind === "authored_prior")).toBe(true);

    const edited = characterProfileSchema.parse({
      ...original,
      bio: "Draws maps in the harbor.",
      voice: "Speaks in short sentences.",
      playerRelationship: { familiarity: "strangers", regard: "neutral", history: "Just met." },
      outfits: [{ id: "studio", name: "Studio", items: [] }],
    });
    await db().update(characters).set({ name: "Iris Gold", profile: edited }).where(eq(characters.id, character.id));

    expect(await expectJson<WorldCharacterImportValues>(await profile())).toEqual({
      name: "Iris", tags: [], profile: JSON.parse(JSON.stringify(original)),
    });
    const before = await expectJson<WorldCharacterImportPreview>(await preview());
    if (before.status !== "ready") throw new Error("Expected an import preview.");
    expect(before).toMatchObject({ actorId, characterName: "Iris" });
    expect(before.differences).toEqual(expect.arrayContaining([
      { field: "name", label: "Name", current: "Iris", incoming: "Iris Gold" },
      { field: "voice", label: "Voice", current: original.voice, incoming: edited.voice },
    ]));

    const request = {
      actorId, fields: ["voice"], previewToken: before.previewToken, requestId: "reviewed-first-voice",
    };
    bindAuthUser(authState, stranger);
    await expectApiError(await profile(), 404, "not_found");
    await expectApiError(await preview(), 404, "not_found");
    await expectApiError(await apply(request), 404, "not_found");
    bindAuthUser(authState, owner);
    await expectApiError(await profile(character.id), 404, "not_found");
    await expectApiError(await preview(character.id), 404, "not_found");
    await expectApiError(await apply({ ...request, actorId: character.id }), 404, "not_found");

    const finalVoice = "Speaks briskly and warmly.";
    await db().update(characters).set({ profile: { ...edited, voice: finalVoice } }).where(eq(characters.id, character.id));
    await expectApiError(await apply(request), 409, "world_import_stale");
    expect(await revisions()).toHaveLength(1);

    const updated = await expectJson<WorldCharacterImportPreview>(await preview());
    if (updated.status !== "ready") throw new Error("Expected a refreshed import preview.");
    const finalRequest = {
      ...request,
      fields: ["voice", "playerRelationship", "outfits"],
      previewToken: updated.previewToken,
      requestId: "reviewed-second-voice",
    };
    await expectApiError(await apply({ ...finalRequest, fields: ["age"] }), 409, "world_import_mismatch");

    const confirmations = await Promise.all([apply(finalRequest), apply(finalRequest)]);
    const results = await Promise.all(confirmations.map((res) => expectJson<{ status: string }>(res)));
    expect(results.map(({ status }) => status).sort()).toEqual(["applied", "replayed"]);
    await expectApiError(await apply({ ...finalRequest, fields: ["bio"] }), 409, "world_import_mismatch");

    const after = await revisions();
    expect(after).toHaveLength(2);
    expect(after[0]).toEqual(founding);
    const imported = {
      ...original, voice: finalVoice, playerRelationship: edited.playerRelationship, outfits: edited.outfits,
    };
    expect(await expectJson<WorldCharacterImportValues>(await profile())).toEqual({
      name: "Iris", tags: [], profile: JSON.parse(JSON.stringify(imported)),
    });

    // Even the first state load sees the original starting conditions.
    const state = await expectJson<{
      persisted: boolean;
      outfitPresetId: string;
      relationship: { history: string };
    }>(await readState(apiRequest(`/api/chats/${world.id}/state`), ctx), 200);
    expect(state).toMatchObject({
      persisted: true,
      outfitPresetId: "",
      relationship: { history: original.playerRelationship.history },
    });

    const [earned] = await db().update(characterChatState).set({
      mindNote: "Trust earned by returning the sealed letter.",
      relationshipRecord: { kind: "", history: "Returned the sealed letter.", looming: false },
    }).where(stateScope).returning();
    if (!earned) throw new Error("Expected the world actor's compatibility state.");
    const next = await expectJson<WorldCharacterImportPreview>(await preview());
    if (next.status !== "ready") throw new Error("Expected an import preview after playing.");
    expect(await expectJson(await apply({
      actorId, fields: ["bio"], previewToken: next.previewToken, requestId: "reviewed-biography",
    }), 200)).toEqual({ status: "applied" });
    expect(await stateRows()).toEqual([earned]);
    expect(await db().select().from(simRelationshipLedger)
      .where(eq(simRelationshipLedger.branchId, world.branchId)).orderBy(asc(simRelationshipLedger.entryId))).toEqual(initialLedger);
    const [savedSource] = await db().select({ name: characters.name, profile: characters.profile })
      .from(characters).where(eq(characters.id, character.id));
    expect(savedSource).toMatchObject({ name: "Iris Gold", profile: { ...edited, voice: finalVoice } });
  });

  it("imports a migrated secondary member with branch history and preserves every linked chat seed", async () => {
    const owner = await seedTestUser("world-import-roster");
    ownerIds.push(owner.id);
    bindAuthUser(authState, owner);
    const starterRelationship = { familiarity: "close", regard: "warm", history: "Studied together for years." };
    const primaryId = newId();
    const secondaryId = newId();
    await db().insert(characters).values([
      { id: primaryId, ownerId: owner.id, name: "Mira" },
      {
        id: secondaryId, ownerId: owner.id, name: "Lena",
        profile: { voice: "Measured.", playerRelationship: starterRelationship },
      },
    ]);
    const world = await expectJson<{ id: string; worldId: string; branchId: string }>(
      await provisionWorld(apiRequest("/api/successor-chats", {
        body: { characterId: primaryId, requestId: "converted-group-world" },
      }), routeCtx()),
      201,
    );
    worldIds.push(world.worldId);

    // Reuse the shipped migration routine to map a legacy group member to a
    // World roster entry. It deliberately creates no simulation actor.
    await db().insert(chatParticipants).values({
      chatId: world.id, characterId: secondaryId, sort: 1, memoryGroupId: newId(),
    });
    await db().execute(sql`SELECT seed_world_character(${world.id})`);
    const members = await db().select().from(worldChatMembers)
      .where(eq(worldChatMembers.chatId, world.id)).orderBy(asc(worldChatMembers.sort));
    const [primary, secondary] = members;
    if (!primary || !secondary) throw new Error("Expected a migrated two-member roster.");
    const actorId = secondary.actorId;
    const originalState = await readDurableBranchState(world.branchId);
    expect(originalState.projection.actors.map((actor) => actor.id)).not.toContain(actorId);

    const [routing] = await db().select({ playerActorId: characterChats.simPlayerActorId })
      .from(characterChats).where(eq(characterChats.id, world.id));
    if (!routing?.playerActorId) throw new Error("Expected the world's player actor.");
    const aliasId = newId();
    await db().insert(characterChats).values({
      id: aliasId, ownerId: owner.id, title: "Another view of the same world",
      engineAuthority: "successor_narrative_view", simBranchId: world.branchId,
      simPrimaryActorId: primary.actorId, simPlayerActorId: routing.playerActorId,
    });
    await db().insert(worldChatMembers).values(members.map((member) => ({
      ...member, chatId: aliasId, memoryGroupId: newId(),
    })));

    const nextRelationship = { familiarity: "strangers", regard: "neutral", history: "Just met." };
    await db().update(characters).set({
      name: "Lena Vale", profile: { voice: "Brisk.", playerRelationship: nextRelationship },
    }).where(eq(characters.id, secondaryId));
    const path = `/api/successor-chats/${world.id}/character-import`;
    const ctx = routeCtx({ chatId: world.id });
    const preview = await expectJson<WorldCharacterImportPreview>(
      await previewImport(apiRequest(path, { query: { actorId } }), ctx),
    );
    if (preview.status !== "ready") throw new Error("Expected an import preview for the secondary member.");
    expect(preview).toMatchObject({ actorId, characterName: "Lena" });
    expect(await expectJson(await confirmImport(apiRequest(path, {
      body: {
        actorId, fields: ["name", "voice", "playerRelationship"],
        previewToken: preview.previewToken, requestId: "apply-secondary-profile",
      },
    }), ctx))).toEqual({ status: "applied" });

    const seeded = await db().select({ chatId: characterChatState.chatId, relationship: characterChatState.relationshipRecord })
      .from(characterChatState)
      .where(and(inArray(characterChatState.chatId, [world.id, aliasId]), eq(characterChatState.characterId, actorId)));
    expect(seeded).toEqual(expect.arrayContaining([world.id, aliasId].map((chatId) => ({
      chatId, relationship: expect.objectContaining({ history: starterRelationship.history }),
    }))));
    expect(seeded).toHaveLength(2);

    const importedState = await readDurableBranchState(world.branchId);
    expect(importedState.projection.actors).toEqual(originalState.projection.actors);
    expect(importedState.events.at(-1)).toMatchObject({
      type: "world_character_profile_imported", actorIds: [],
      payload: { actorId, rosterOnly: true, previousName: "Lena", name: "Lena Vale" },
    });

    for (const [state, name, voice] of [
      [originalState, "Lena", "Measured."],
      [importedState, "Lena Vale", "Brisk."],
    ] as const) {
      const { childBranchId } = await forkBranch({
        parentBranchId: world.branchId, childBranchId: newId(), atSequence: state.projection.headSequence,
        principal: { kind: "player", principalId: owner.id }, reason: "retake",
      });
      await db().update(characterChats).set({ simBranchId: childBranchId }).where(eq(characterChats.id, aliasId));
      const copy = await expectJson<WorldCharacterImportValues>(
        await readProfile(apiRequest(`/api/successor-chats/${aliasId}/character-profile`, { query: { actorId } }),
          routeCtx({ chatId: aliasId })),
      );
      expect(copy).toMatchObject({ name, profile: { voice } });
      expect(await rebuildDurableBranchProjection(childBranchId)).toMatchObject({ matches: true });
    }

    // An invalid primary mapping cannot use the exception for secondary
    // members, even when it points at an otherwise valid roster-only copy.
    await db().delete(worldChatMembers).where(and(eq(worldChatMembers.chatId, aliasId), eq(worldChatMembers.sort, 0)));
    await db().update(worldChatMembers).set({ sort: 0 })
      .where(and(eq(worldChatMembers.chatId, aliasId), eq(worldChatMembers.actorId, actorId)));
    await db().update(characterChats).set({ simPrimaryActorId: actorId }).where(eq(characterChats.id, aliasId));
    await expectApiError(await previewImport(apiRequest(`/api/successor-chats/${aliasId}/character-import`, {
      query: { actorId },
    }), routeCtx({ chatId: aliasId })), 404, "not_found");
  });
});
