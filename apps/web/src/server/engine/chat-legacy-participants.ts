import { and, asc, eq, inArray } from "drizzle-orm";
import { characterChats, characters, chatParticipants, chatPlaytestRuns, db } from "../db";

// Use a positive list of legacy authorities. An unrouted successor chat or
// one with a missing profile must never enter this Library-backed query.
const legacyAuthority = inArray(characterChats.engineAuthority, ["legacy_chat", "successor_shadow"]);

export async function loadLegacyChatRoster(chatId: string, ownerId: string) {
  return db()
    .select({
      chatId: characterChats.id,
      scenarioChatId: chatPlaytestRuns.chatId,
      ownerId: characterChats.ownerId,
      title: characterChats.title,
      archivedAt: characterChats.archivedAt,
      lastMessageAt: characterChats.lastMessageAt,
      lastReplyFailure: characterChats.lastReplyFailure,
      memoryGroupId: chatParticipants.memoryGroupId,
      sort: chatParticipants.sort,
      characterId: characters.id,
      characterName: characters.name,
      profile: characters.profile,
      avatarImageId: characters.avatarImageId,
      chatModel: characters.chatModel,
    })
    .from(characterChats)
    .innerJoin(chatParticipants, eq(chatParticipants.chatId, characterChats.id))
    .innerJoin(characters, eq(characters.id, chatParticipants.characterId))
    .leftJoin(chatPlaytestRuns, eq(chatPlaytestRuns.chatId, characterChats.id))
    .where(and(eq(characterChats.id, chatId), eq(characterChats.ownerId, ownerId), legacyAuthority))
    .orderBy(asc(chatParticipants.sort));
}

export async function loadLegacyChatPrimaryName(chatId: string): Promise<string | undefined> {
  const [character] = await db()
    .select({ name: characters.name })
    .from(characterChats)
    .innerJoin(chatParticipants, eq(chatParticipants.chatId, characterChats.id))
    .innerJoin(characters, eq(characters.id, chatParticipants.characterId))
    .where(and(eq(characterChats.id, chatId), legacyAuthority))
    .orderBy(asc(chatParticipants.sort))
    .limit(1);
  return character?.name;
}
