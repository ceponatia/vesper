import { and, asc, eq } from "drizzle-orm";
import { afterAll, describe, expect, it, vi } from "vitest";
import type {
  ApplyWorldCharacterImport,
  WorldCharacterImportPreview,
  WorldCharacterImportValues,
} from "@/contracts/world/character-import";
import { characterProfileSchema } from "@/contracts/world/profile";
import { characterChatState, characters, db, simRelationshipLedger, simWorlds, worldCharacterRevisions } from "@/server/db";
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
let worldId: string | undefined;

afterAll(async () => {
  if (ready) {
    if (worldId) await db().delete(simWorlds).where(eq(simWorlds.id, worldId));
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
    worldId = world.worldId;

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
});
