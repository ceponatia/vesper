import { deleteChat, previewWorldCharacterImport, loadWorldPrimary } from "@/server/engine";
import { readFile } from "node:fs/promises";
import { eq, inArray, sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { newId } from "@/lib/ids";
import { characterChatMessages, characterChats, characters, db, images, simWorlds, worldCharacterRevisions } from "@/server/db";
import { deleteNonGalleryCharacterImages } from "@/server/images";
import {
  apiRequest, bindAuthUser, endTestPool, expectJson, probeIntegrationDb, purgeOwnerRows, routeCtx, seedTestUser,
} from "@/server/test-support";
import { DELETE as removePortrait, GET as readPortrait } from "../characters/[id]/portraits/[imageId]/route";
import { POST as addParticipant } from "../chats/[chatId]/participants/route";
import { DELETE as removeSource } from "../characters/[id]/route";
import { GET as chatList } from "../chats/route";
import { GET as transcript } from "../chats/[chatId]/route";
import { POST as create } from "./route";

const auth = vi.hoisted(() => ({ user: { id: "", email: "", name: "World owner", role: "user" as "user" | "admin" } }));
vi.mock("@/server/auth", async () => (await import("@/server/test-support")).routeAuthModule(auth));

const ready = await probeIntegrationDb("world-character-retention.int.test", "world_character_revisions");
const worlds: string[] = [];
let ownerId = "";

beforeAll(async () => {
  if (!ready) return;
  const user = await seedTestUser("world-retention");
  bindAuthUser(auth, user);
  ownerId = user.id;
});
afterAll(async () => {
  if (ready && ownerId) {
    if (worlds.length) await db().delete(simWorlds).where(inArray(simWorlds.id, worlds));
    await purgeOwnerRows([ownerId]);
  }
  await endTestPool();
});

describe.runIf(ready)("world character retention", () => {
  it("keeps portraits, speaker and both copies after source deletion, then releases only the deleted world", async () => {
    const sourceId = newId();
    const portrait = newId();
    await db().insert(images).values({
      ownerId, id: portrait, kind: "avatar", entityKind: "character", entityId: sourceId,
      status: "ready", path: `images/${ownerId}/${portrait}.webp`,
    });
    await db().insert(characters).values({ ownerId, id: sourceId, name: "Helen",
      profile: { bio: "The mapmaker." }, avatarImageId: portrait });
    const provision = async (requestId: string) => {
      const result = await expectJson<{ id: string; worldId: string; branchId: string }>(
        await create(apiRequest("/api/successor-chats", { body: { requestId, characterId: sourceId } }), routeCtx()), 201);
      worlds.push(result.worldId);
      return result;
    };
    const a = await provision("retained-a");
    const b = await provision("retained-b");
    const primary = await loadWorldPrimary(b.id);
    if (!primary) throw new Error("Expected a copied character");
    await db().insert(characterChatMessages).values({
      id: newId(), chatId: b.id, speakerWorldActorId: primary.id, role: "assistant", content: "Look at this map.",
    });
    const attach = await addParticipant(apiRequest(`/api/chats/${a.id}/participants`, { body: { characterId: sourceId } }),
      routeCtx({ chatId: a.id }));
    expect(attach.status).toBe(409);
    const drop = await removePortrait(apiRequest(`/api/characters/${sourceId}/portraits/${portrait}`, { method: "DELETE" }),
      routeCtx({ id: sourceId, imageId: portrait }));
    expect(drop.status).toBe(200);
    const retired = await readPortrait(apiRequest(`/api/characters/${sourceId}/portraits/${portrait}`),
      routeCtx({ id: sourceId, imageId: portrait }));
    expect(retired.status).toBe(404);
    expect(await db().select().from(images).where(eq(images.id, portrait))).toHaveLength(1);
    const removed = await removeSource(apiRequest(`/api/characters/${sourceId}`, { method: "DELETE" }), routeCtx({ id: sourceId }));
    expect(removed.status).toBe(200);
    // Exercise the same purge synchronously, irrespective of detached cleanup timing.
    expect(await deleteNonGalleryCharacterImages(sourceId, ownerId)).toBe(0);
    expect(await provision("retained-a")).toEqual(a);
    expect(await loadWorldPrimary(a.id)).toMatchObject({ name: "Helen", avatarImageId: portrait });
    expect(await previewWorldCharacterImport({ chatId: b.id, ownerId })).toEqual({
      status: "unavailable", reason: "source_missing",
    });
    const list = await expectJson<{ chats: unknown[] }>(await chatList(apiRequest("/api/chats"), routeCtx()), 200);
    expect(list.chats).toEqual(expect.arrayContaining([a, b].map(({ id }) => expect.objectContaining({
      id, characterName: "Helen", avatarImageId: portrait,
    }))));
    await deleteChat(a.id, ownerId);
    expect(await db().select().from(worldCharacterRevisions).where(eq(worldCharacterRevisions.branchId, a.branchId))).toEqual([]);
    expect(await loadWorldPrimary(b.id)).toEqual(primary);
    expect(await db().select().from(images).where(eq(images.id, portrait))).toHaveLength(1);
    const reply = await transcript(apiRequest(`/api/chats/${b.id}`), routeCtx({ chatId: b.id }));
    expect(await expectJson(reply, 200)).toMatchObject({
      character: { id: primary.id, name: "Helen", avatarImageId: portrait },
      messages: [{ speakerCharacterId: primary.id, content: "Look at this map." }],
    });
    // A second conversation explicitly linked to the same branch must not
    // take that world's profile or portrait with it when it goes away.
    const sibling = newId();
    const [link] = await db().select({ simPlayerActorId: characterChats.simPlayerActorId })
      .from(characterChats).where(eq(characterChats.id, b.id));
    if (!link?.simPlayerActorId) throw new Error("Expected a linked player");
    await db().insert(characterChats).values({ id: sibling, ownerId, title: "Another view" });
    await db().update(characterChats).set({
      simBranchId: b.branchId, simPlayerActorId: link.simPlayerActorId,
      simPrimaryActorId: primary.id, engineAuthority: "successor_narrative_view",
    }).where(eq(characterChats.id, sibling));
    expect(await loadWorldPrimary(sibling)).toEqual(primary);
    await deleteChat(sibling, ownerId);
    expect(await loadWorldPrimary(b.id)).toEqual(primary);
    await deleteChat(b.id, ownerId);
    expect(await db().select().from(images).where(eq(images.id, portrait))).toHaveLength(0);
  });

  it("runs the shipped upgrade on populated pre-copy tables and never refreshes a recovered profile", async () => {
    const migration = await readFile("drizzle/0172_world_characters.sql", "utf8");
    const stateMigration = await readFile("drizzle/0173_world_chat_state.sql", "utf8");
    const edgeMigration = await readFile("drizzle/0174_world_chat_relationships.sql", "utf8");
    const schema = `test_upgrade_${newId()}`;
    // An isolated schema is rolled back even on assertion failure. Only the
    // generated FK target namespaces differ from the actual release SQL.
    const rollback = new Error("rollback verified fixture");
    await expect(db().transaction(async (tx) => {
      await tx.execute(sql.raw(`create schema "${schema}"`));
      await tx.execute(sql.raw(`set local search_path to "${schema}"`));
      await tx.execute(sql.raw(`
        create table sim_branches (id text primary key, parent_branch_id text);
        create table sim_characters (branch_id text, character_id text, name text);
        create table character_chats (id text primary key, owner_id text, sim_branch_id text, sim_primary_actor_id text,
          sim_player_actor_id text, engine_authority text, created_at timestamptz);
        create table chat_participants (chat_id text, character_id text, memory_group_id text, sort integer);
        create table character_chat_messages (chat_id text, speaker_character_id text);
        create table characters (id text primary key, owner_id text, name text, profile jsonb, tags jsonb, avatar_image_id text,
          accepted_avatar_image_id text, chat_model text);
        create table character_chat_relationships (chat_id text, from_character_id text references characters(id) on delete cascade,
          to_character_id text references characters(id) on delete cascade, record jsonb);
        create table character_chat_state (chat_id text, character_id text, mind_note text,
          constraint character_chat_state_character_id_characters_id_fk foreign key (character_id) references characters(id));
        insert into sim_branches values ('root',null), ('fork','root'), ('lost',null), ('bad',null), ('late',null);
        insert into sim_characters select id,'primary','Original' from sim_branches;
        insert into character_chats select id,'owner',id,'primary','player','successor_authoritative',now()
          from sim_branches where id in ('fork','lost','bad');
        insert into characters values ('first','owner','Renamed','{"bio":"Original profile"}','[]','portrait',null,''),
          ('second','owner','Rin','{}','[]',null,null,''),
          ('invalid','owner','Invalid','[]','[]',null,null,'');
        insert into chat_participants values ('fork','first','memory',0), ('fork','second','memory2',1), ('bad','invalid','memory-b',0);
        insert into character_chat_relationships values ('fork','first','second','{"history":"Taught me to sail."}');
        insert into character_chat_state values ('fork','first','History'), ('ordinary','first','Legacy');
        insert into character_chat_messages values ('fork','first');
      `));
      for (const stmt of migration.split("--> statement-breakpoint")) {
        await tx.execute(sql.raw(stmt.replaceAll('"public".', `"${schema}".`)));
      }
      for (const stmt of stateMigration.split("--> statement-breakpoint")) {
        await tx.execute(sql.raw(stmt.replaceAll('"public".', `"${schema}".`)));
      }
      for (const stmt of edgeMigration.split("--> statement-breakpoint")) {
        await tx.execute(sql.raw(stmt.replaceAll('"public".', `"${schema}".`)));
      }
      const rows = async () => (await tx.execute(sql.raw(
        "select branch_id, actor_id, name, profile, provenance from world_character_revisions order by branch_id, actor_id",
      ))).rows;
      expect(await rows()).toEqual([
        expect.objectContaining({ branch_id: "bad", provenance: "unavailable" }),
        expect.objectContaining({ branch_id: "lost", provenance: "unavailable" }),
        expect.objectContaining({ branch_id: "root", actor_id: expect.stringMatching(/^member-/), name: "Rin", provenance: "backfill" }),
        { branch_id: "root", actor_id: "primary", name: "Original", profile: { bio: "Original profile" }, provenance: "backfill" },
      ]);
      expect((await tx.execute(sql.raw("select speaker_world_actor_id from character_chat_messages"))).rows)
        .toEqual([{ speaker_world_actor_id: "primary" }]);
      await tx.execute(sql.raw("update characters set profile = '{}'; select seed_world_character('fork')"));
      expect((await rows()).at(-1)?.profile).toEqual({ bio: "Original profile" });
      // An older app instance links a chat after the migration and before rollout finishes.
      await tx.execute(sql.raw(`
        insert into character_chats values ('late','owner',null,null,null,'legacy_chat',now());
        insert into chat_participants values ('late','first','memory-late',0), ('late','second','memory-other',1);
        insert into character_chat_relationships values ('late','second','first','{"history":"Won a race."}');
        update character_chats set sim_branch_id='late', sim_primary_actor_id='primary', sim_player_actor_id='player',
          engine_authority='successor_narrative_view' where id='late';
      `));
      expect(await rows()).toContainEqual(expect.objectContaining({ branch_id: "late", provenance: "backfill" }));
      await tx.execute(sql.raw("delete from characters where id='first'"));
      expect((await tx.execute(sql.raw("select character_id, world_actor_id, mind_note from character_chat_state"))).rows)
        .toEqual([{ character_id: "primary", world_actor_id: "primary", mind_note: "History" }]);
      expect((await tx.execute(sql.raw("select * from world_chat_relationships order by chat_id"))).rows).toEqual([
        { chat_id: "fork", from_actor_id: "primary", to_actor_id: expect.stringMatching(/^member-/), record: { history: "Taught me to sail." } },
        { chat_id: "late", from_actor_id: expect.stringMatching(/^member-/), to_actor_id: "primary", record: { history: "Won a race." } },
      ]);
      throw rollback;
    })).rejects.toBe(rollback);
  });
});
