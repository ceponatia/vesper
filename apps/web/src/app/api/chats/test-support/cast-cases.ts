import { and, eq } from "drizzle-orm";
import type { NextRequest } from "next/server";
import { describe, expect, it } from "vitest";
import {
  characterChats,
  characterChatState,
  characters,
  characterRelationships,
  chatScenarioPresets,
  db,
  imageReferences,
  images,
} from "@/server/db";
import { apiRequest, canonicalImageRow, expectJson, routeCtx, type TestAuthState } from "@/server/test-support";
import { POST as chatsCreate } from "../route";
import { DELETE as chatDelete, GET as chatGet } from "../[chatId]/route";
import { GET as sceneList } from "../[chatId]/scene/route";
import { GET as stateGet, PATCH as statePatch } from "../[chatId]/state/route";
import { POST as participantAdd } from "../[chatId]/participants/route";
import { GET as matrixGet, PUT as matrixPut } from "../[chatId]/relationships/route";
import { GET as libGet, PUT as libPut } from "../../characters/[id]/relationships/route";
import { DELETE as participantRemove, PATCH as participantPatch } from "../[chatId]/participants/[characterId]/route";
import { ctx, createReq, getReq, delReq, stateReq, createChat } from "./route-fixtures";

export function registerChatCastCases({ ready, authState, ids }: {
  ready: boolean;
  authState: TestAuthState;
  ids: Readonly<{ character: string; otherCharacter: string }>;
}): void {
  describe.runIf(ready)("roster — participants add/remove/presence", () => {
    const pCtx = (chatId: string, characterId: string) => routeCtx({ chatId, characterId });
    const addReq = (chatId: string, body: unknown): NextRequest =>
      apiRequest(`/api/chats/${chatId}/participants`, { body });
    const presenceReq = (chatId: string, characterId: string, presence: string): NextRequest =>
      apiRequest(`/api/chats/${chatId}/participants/${characterId}`, { method: "PATCH", body: { presence } });
    const removeReq = (chatId: string, characterId: string): NextRequest =>
      apiRequest(`/api/chats/${chatId}/participants/${characterId}`, { method: "DELETE" });

    const mkCharacter = async (name: string): Promise<string> => {
      const [row] = await db().insert(characters).values({ ownerId: authState.user.id, name, profile: {} }).returning();
      if (!row) throw new Error("failed to seed character");
      return row.id;
    };

    it("adds a member, reflects it in the GET roster, and flips presence through the state row", async () => {
      const chat = await createChat(ids.character);
      const joinerId = await mkCharacter("Rhett");

      const added = await participantAdd(addReq(chat.id, { characterId: joinerId }), ctx(chat.id));
      expect(added.status).toBe(201);

      const got = await expectJson<{ roster: Array<{ characterId: string; sort: number; presence: string }> }>(
        await chatGet(getReq(chat.id), ctx(chat.id)),
      );
      expect(got.roster.map((m) => m.characterId)).toEqual([ids.character, joinerId]);
      expect(got.roster.map((m) => m.sort)).toEqual([0, 1]);
      expect(got.roster.every((m) => m.presence === "present")).toBe(true);

      // A duplicate add is refused.
      expect((await participantAdd(addReq(chat.id, { characterId: joinerId }), ctx(chat.id))).status).toBe(409);

      // Presence flip persists on the (lazily seeded) state row and rides the GET.
      const flipped = await participantPatch(presenceReq(chat.id, joinerId, "away"), pCtx(chat.id, joinerId));
      expect(flipped.status).toBe(200);
      const after = await expectJson<{ roster: Array<{ characterId: string; presence: string }> }>(
        await chatGet(getReq(chat.id), ctx(chat.id)),
      );
      expect(after.roster.find((m) => m.characterId === joinerId)?.presence).toBe("away");
      const [stateRow] = await db()
        .select({ presence: characterChatState.presence })
        .from(characterChatState)
        .where(and(eq(characterChatState.chatId, chat.id), eq(characterChatState.characterId, joinerId)));
      expect(stateRow?.presence).toBe("away");
    });

    it("state GET/PATCH target any roster member via ?characterId= (followups ruling 13)", async () => {
      const chat = await createChat(ids.character);
      const joinerId = await mkCharacter("Sheet Target");
      await participantAdd(addReq(chat.id, { characterId: joinerId }), ctx(chat.id));

      expect((await statePatch(stateReq(chat.id, { outfit: "a borrowed jacket" }, joinerId), ctx(chat.id))).status).toBe(400);
      const targetPatch = stateReq(chat.id, { regard: 33 }, joinerId);
      expect((await statePatch(targetPatch, ctx(chat.id))).status).toBe(200);
      const [row] = await db()
        .select({ regard: characterChatState.regard, outfit: characterChatState.outfit })
        .from(characterChatState)
        .where(and(eq(characterChatState.chatId, chat.id), eq(characterChatState.characterId, joinerId)));
      expect(row?.regard).toBe(33);
      expect(row?.outfit).toBe("");

      // GET returns the member's own snapshot…
      const get = await stateGet(
        apiRequest(`/api/chats/${chat.id}/state`, { query: { characterId: joinerId } }),
        ctx(chat.id),
      );
      expect((await expectJson<{ regard: number }>(get, 200)).regard).toBe(33);
      // …and an out-of-roster id 404s.
      const bad = await stateGet(
        apiRequest(`/api/chats/${chat.id}/state`, { query: { characterId: ids.otherCharacter } }),
        ctx(chat.id),
      );
      expect(bad.status).toBe(404);
    });

    it("caps the roster at 4 and refuses foreign characters", async () => {
      const chat = await createChat(ids.character);
      for (const name of ["Cap B", "Cap C", "Cap D"]) {
        const memberId = await mkCharacter(name);
        expect((await participantAdd(addReq(chat.id, { characterId: memberId }), ctx(chat.id))).status).toBe(201);
      }
      const overflowId = await mkCharacter("Cap E");
      expect((await participantAdd(addReq(chat.id, { characterId: overflowId }), ctx(chat.id))).status).toBe(409);
      // Another owner's character is unreachable regardless of the cap.
      const fresh = await createChat(ids.character);
      expect((await participantAdd(addReq(fresh.id, { characterId: ids.otherCharacter }), ctx(fresh.id))).status).toBe(404);
    });

    it("never removes the last member; removing the primary promotes the next (sort renumbers)", async () => {
      const chat = await createChat(ids.character);
      expect((await participantRemove(removeReq(chat.id, ids.character), pCtx(chat.id, ids.character))).status).toBe(409);

      const joinerId = await mkCharacter("Heir");
      await participantAdd(addReq(chat.id, { characterId: joinerId }), ctx(chat.id));
      const removed = await participantRemove(removeReq(chat.id, ids.character), pCtx(chat.id, ids.character));
      expect(removed.status).toBe(200);
      const got = await expectJson<{
        roster: Array<{ characterId: string; sort: number }>;
        character: { id: string };
      }>(await chatGet(getReq(chat.id), ctx(chat.id)));
      expect(got.roster).toEqual([expect.objectContaining({ characterId: joinerId, sort: 0 })]);
      // The promoted member is now the envelope's primary character card.
      expect(got.character.id).toBe(joinerId);
    });

    it("keeps a scene filed under the old primary in the chat's scene list after that primary is removed (#436)", async () => {
      const chat = await createChat(ids.character);
      const bId = await mkCharacter("Bea Heir");
      await participantAdd(addReq(chat.id, { characterId: bId }), ctx(chat.id));

      // A scene filed under A (the primary at render time), sent by B (a selfie).
      const [scene] = await db()
        .insert(images)
        .values(
          canonicalImageRow({
            ownerId: authState.user.id,
            kind: "scene" as const,
            entityKind: "character" as const,
            entityId: ids.character,
            chatId: chat.id,
            prompt: "selfie moment",
          }),
        )
        .returning({ id: images.id });
      if (!scene) throw new Error("failed to seed participant scene");
      await db().insert(imageReferences).values({
        sceneImageId: scene.id,
        kind: "character",
        entityId: bId,
        name: "Bea Heir",
        source: "generated",
      });

      // Remove A through the real route: B is promoted to primary.
      expect((await participantRemove(removeReq(chat.id, ids.character), pCtx(chat.id, ids.character))).status).toBe(200);
      const got = await expectJson<{ character: { id: string } }>(await chatGet(getReq(chat.id), ctx(chat.id)));
      expect(got.character.id).toBe(bId);

      const res = await sceneList(getReq(chat.id), ctx(chat.id));
      const { scenes } = await expectJson<{ scenes: { id: string; references: unknown[] }[] }>(res, 200);
      expect(scenes.map((s) => s.id)).toEqual([scene.id]);
      expect(scenes[0]?.references).toEqual([{ kind: "character", id: bId, name: "Bea Heir" }]);

      await chatDelete(delReq(chat.id), ctx(chat.id));
    });

    it("seeds the shared premise, but does not apply legacy outfit text", async () => {
      const [preset] = await db()
        .insert(chatScenarioPresets)
        .values({
          ownerId: authState.user.id,
          name: "Group scene",
          premise: "A rain-soaked rooftop bar.",
          outfit: "a red slip dress",
          startingRelationship: { familiarity: "acquainted", regard: "warm", kind: "old regulars", history: "", looming: false },
        })
        .returning({ id: chatScenarioPresets.id });
      if (!preset) throw new Error("failed to seed preset");
      const secondId = await mkCharacter("Second Seat");

      const res = await chatsCreate(
        createReq({ characterIds: [ids.character, secondId], memory: "fresh", presetId: preset.id }),
        routeCtx(),
      );
      const { id: chatId } = await expectJson<{ id: string }>(res, 201);

      // The premise lives once on the chat row — every roster member reads the
      // same scenario.
      const [scenario] = await db()
        .select({ premise: characterChats.premise })
        .from(characterChats)
        .where(eq(characterChats.id, chatId));
      expect(scenario?.premise).toBe("A rain-soaked rooftop bar.");

      const states = await db()
        .select({
          characterId: characterChatState.characterId,
          outfit: characterChatState.outfit,
        })
        .from(characterChatState)
        .where(eq(characterChatState.chatId, chatId));
      const primary = states.find((s) => s.characterId === ids.character);
      const second = states.find((s) => s.characterId === secondId);
      expect(primary?.outfit).toBe("");
      expect(second?.outfit).toBe("");
    });
  });

  describe.runIf(ready)("relationship matrix — seeding + routes", () => {
    const mkCharacter = async (name: string): Promise<string> => {
      const [row] = await db().insert(characters).values({ ownerId: authState.user.id, name, profile: {} }).returning();
      if (!row) throw new Error("failed to seed character");
      return row.id;
    };
    const matrixReq = (chatId: string, body: unknown): NextRequest =>
      apiRequest(`/api/chats/${chatId}/relationships`, { method: "PUT", body });
    const libReq = (id: string, body: unknown): NextRequest =>
      apiRequest(`/api/characters/${id}/relationships`, { method: "PUT", body });
    const idCtx = (id: string) => routeCtx({ id });

    it("creation seeds the matrix from library defaults at band midpoints", async () => {
      const aId = await mkCharacter("Edge A");
      const bId = await mkCharacter("Edge B");
      await db().insert(characterRelationships).values({
        fromCharacterId: aId,
        toCharacterId: bId,
        record: { familiarity: "deeply_known", regard: "cool", kind: "estranged friends", history: "", looming: false },
      });

      const res = await chatsCreate(createReq({ characterIds: [aId, bId], memory: "fresh" }), routeCtx());
      const { id: chatId } = await expectJson<{ id: string }>(res, 201);

      const got = await matrixGet(apiRequest(`/api/chats/${chatId}/relationships`), ctx(chatId));
      const body = await expectJson<{ edges: Array<{ fromCharacterId: string; toCharacterId: string; record: { familiarity: number; regard: number; kind: string } }> }>(got);
      const edge = body.edges.find((e) => e.fromCharacterId === aId && e.toCharacterId === bId);
      expect(edge).toBeDefined();
      if (!edge) throw new Error("missing seeded relationship edge");
      expect(edge.record.kind).toBe("estranged friends");
      expect(edge.record.familiarity).toBeGreaterThan(50); // deeply_known midpoint
      expect(edge.record.regard).toBeLessThan(0); // cool midpoint
    });

    it("PUT upserts roster edges and refuses foreign characters", async () => {
      const aId = await mkCharacter("Put A");
      const bId = await mkCharacter("Put B");
      const res = await chatsCreate(createReq({ characterIds: [aId, bId], memory: "fresh" }), routeCtx());
      const { id: chatId } = await expectJson<{ id: string }>(res, 201);

      const put = await matrixPut(
        matrixReq(chatId, {
          edges: [
            { fromCharacterId: aId, toCharacterId: bId, record: { familiarity: "familiar", regard: "warm", kind: "old flames", history: "", looming: true } },
          ],
        }),
        ctx(chatId),
      );
      const body = await expectJson<{ edges: Array<{ record: { kind: string; looming: boolean } }> }>(put, 200);
      expect(body.edges[0]?.record.kind).toBe("old flames");
      expect(body.edges[0]?.record.looming).toBe(true);

      const bad = await matrixPut(
        matrixReq(chatId, {
          edges: [{ fromCharacterId: aId, toCharacterId: ids.otherCharacter, record: { familiarity: "strangers", regard: "neutral", kind: "", history: "", looming: false } }],
        }),
        ctx(chatId),
      );
      expect(bad.status).toBe(404);
    });

    it("library defaults PUT/GET roundtrip with replace-set semantics", async () => {
      const aId = await mkCharacter("Lib A");
      const bId = await mkCharacter("Lib B");
      const cId = await mkCharacter("Lib C");

      // Library defaults are a replace-set (owner ruling 2026-07-07) guarded by
      // optimistic concurrency since #522: PUT must name the `baseRevision` it
      // is replacing.
      const put1 = await libPut(
        libReq(aId, {
          baseRevision: 0,
          edges: [
            { toCharacterId: bId, record: { familiarity: "acquainted", regard: "friendly", kind: "coworkers", history: "", looming: false } },
            { toCharacterId: cId, record: { familiarity: "strangers", regard: "neutral", kind: "", history: "", looming: false } },
          ],
        }),
        idCtx(aId),
      );
      const saved1 = await expectJson<{ revision: number }>(put1, 200);

      // Replace-set: dropping C keeps only B.
      await libPut(
        libReq(aId, {
          baseRevision: saved1.revision,
          edges: [{ toCharacterId: bId, record: { familiarity: "familiar", regard: "warm", kind: "coworkers", history: "", looming: false } }],
        }),
        idCtx(aId),
      );
      const got = await expectJson<{
        edges: Array<{ toCharacterId: string; toName: string; record: { familiarity: string } }>;
      }>(await libGet(apiRequest(`/api/characters/${aId}/relationships`), idCtx(aId)));
      expect(got.edges).toHaveLength(1);
      expect(got.edges[0]?.toCharacterId).toBe(bId);
      expect(got.edges[0]?.toName).toBe("Lib B");
      expect(got.edges[0]?.record.familiarity).toBe("familiar");
    });
  });
}
