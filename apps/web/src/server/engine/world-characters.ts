import { and, asc, eq, inArray, isNotNull, sql } from "drizzle-orm";
import { z } from "zod";
import { characterProfileSchema, emptyCharacterProfile, type CharacterProfile } from "@/contracts/world/profile";
import { characterChats, db, worldChatMembers, type worldCharacterRevisions } from "@/server/db";
import { log } from "@/server/log";
import { readWorldCharacterRevision } from "./simulation/world-character-history";
import type { SimTx } from "./simulation/trigger-projector";

/** Only a validated revision can cross into gameplay. A Library row has no world identity. */
export interface WorldCharacter {
  readonly scope: "world";
  readonly id: string;
  readonly branchId: string;
  readonly sequence: number;
  readonly name: string;
  readonly profile: CharacterProfile;
  readonly tags: string[];
  readonly avatarImageId: string | null;
  readonly acceptedAvatarImageId: string | null;
  readonly chatModel: string;
  readonly available: boolean;
}

export type WorldRevision = typeof worldCharacterRevisions.$inferSelect;
type Reader = Pick<SimTx, "select">;
export const worldChatCondition = sql`${and(
  inArray(characterChats.engineAuthority, ["successor_narrative_view", "successor_authoritative"]),
  isNotNull(characterChats.simBranchId),
  isNotNull(characterChats.simPrimaryActorId),
  isNotNull(characterChats.simPlayerActorId),
)}`;

export function worldCharacterFromRevision(row: WorldRevision, branchId: string): WorldCharacter {
  const parsed = characterProfileSchema.safeParse(row.profile);
  const tags = z.array(z.string()).safeParse(row.tags);
  const available = row.provenance !== "unavailable" && parsed.success && tags.success;
  if (!available) {
    log.warn("engine.sim", "World character has no recoverable authored profile", {
      code: "world_character.unavailable", branchId, actorId: row.actorId,
    });
  }
  return {
    scope: "world", id: row.actorId, branchId, sequence: row.sequence, name: row.name,
    profile: parsed.success ? parsed.data : emptyCharacterProfile(),
    tags: tags.success ? tags.data : [], avatarImageId: row.avatarImageId,
    acceptedAvatarImageId: row.acceptedAvatarImageId, chatModel: row.chatModel, available,
  };
}

export async function loadWorldMember(
  reader: Reader, anchor: { branchId: string; ownerId: string }, actorId: string, throughSequence?: number,
): Promise<WorldCharacter | undefined> {
  const row = await readWorldCharacterRevision(reader, anchor.branchId, actorId, throughSequence);
  return row?.ownerId === anchor.ownerId ? worldCharacterFromRevision(row, anchor.branchId) : undefined;
}

export async function loadWorldPrimary(
  chatId: string, options?: { throughSequence?: number },
): Promise<WorldCharacter | undefined> {
  const [chat] = await db()
    .select({ branchId: characterChats.simBranchId, actorId: characterChats.simPrimaryActorId, ownerId: characterChats.ownerId })
    .from(characterChats).where(and(eq(characterChats.id, chatId), worldChatCondition));
  if (!chat?.branchId || !chat.actorId) return undefined;
  return loadWorldMember(db(), { branchId: chat.branchId, ownerId: chat.ownerId }, chat.actorId, options?.throughSequence);
}

export async function readWorldCharacterProfile(input: { chatId: string; ownerId: string; actorId: string }) {
  const [link] = await db().select({ branchId: characterChats.simBranchId }).from(characterChats)
    .innerJoin(worldChatMembers, eq(worldChatMembers.chatId, characterChats.id))
    .where(and(eq(characterChats.id, input.chatId), eq(characterChats.ownerId, input.ownerId),
      eq(worldChatMembers.actorId, input.actorId), worldChatCondition));
  if (!link?.branchId) return null;
  return (await loadWorldMember(db(), { branchId: link.branchId, ownerId: input.ownerId }, input.actorId)) ?? null;
}

export async function loadWorldRoster(chatId: string, ownerId: string, branchId: string) {
  const members = await db().select().from(worldChatMembers)
    .where(eq(worldChatMembers.chatId, chatId)).orderBy(asc(worldChatMembers.sort));
  const roster = await Promise.all(members.map(async ({ actorId, memoryGroupId, sort }) => {
    const character = await loadWorldMember(db(), { branchId, ownerId }, actorId);
    return character && { characterId: actorId, character, memoryGroupId, sort };
  }));
  return roster.filter((entry) => entry !== undefined);
}

// Lists read the same name projection an import updates under the branch lock.
// The founding revision owns both immutable portrait references across forks.
export const worldCardName = sql<string>`(select sc.name from sim_characters sc
  where sc.branch_id = ${characterChats.simBranchId} and sc.character_id = ${characterChats.simPrimaryActorId})`;
export const worldCardAvatar = sql<string | null>`(select r.avatar_image_id from world_character_revisions r
  join sim_branches origin on origin.id = r.branch_id
  join sim_branches current_branch on current_branch.world_id = origin.world_id
  where current_branch.id = ${characterChats.simBranchId} and r.actor_id = ${characterChats.simPrimaryActorId}
    and r.owner_id = ${characterChats.ownerId} and r.sequence = 0 limit 1)`;
