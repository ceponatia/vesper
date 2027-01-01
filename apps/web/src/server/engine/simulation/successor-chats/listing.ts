import { and, desc, eq, inArray, ne } from "drizzle-orm";
import { characterChats, characters, chatParticipants, db, simBranches } from "@/server/db";

/** List this owner's successor chats, newest first, with each world's clock. */
export async function listSuccessorChats(ownerId: string) {
  const rows = await db()
    .select({
      id: characterChats.id,
      title: characterChats.title,
      authority: characterChats.engineAuthority,
      simBranchId: characterChats.simBranchId,
      lastMessageAt: characterChats.lastMessageAt,
    })
    .from(characterChats)
    .where(and(eq(characterChats.ownerId, ownerId), ne(characterChats.engineAuthority, "legacy_chat")))
    .orderBy(desc(characterChats.lastMessageAt))
    .limit(100);
  if (rows.length === 0) return { chats: [] };

  const branchIds = rows.flatMap((row) => (row.simBranchId ? [row.simBranchId] : []));
  const branches = branchIds.length
    ? await db()
        .select({ id: simBranches.id, storySecond: simBranches.storySecond })
        .from(simBranches)
        .where(inArray(simBranches.id, branchIds))
    : [];
  const clocks = new Map(branches.map((branch) => [branch.id, branch.storySecond]));
  const primaries = await db()
    .select({ chatId: chatParticipants.chatId, sort: chatParticipants.sort, name: characters.name })
    .from(chatParticipants)
    .innerJoin(characters, eq(characters.id, chatParticipants.characterId))
    .where(inArray(chatParticipants.chatId, rows.map((row) => row.id)));
  const primaryName = new Map<string, string>();
  for (const row of primaries.sort((a, b) => b.sort - a.sort)) primaryName.set(row.chatId, row.name);

  return {
    chats: rows.map((row) => ({
      id: row.id,
      title: row.title,
      characterName: primaryName.get(row.id) ?? "",
      authority: row.authority,
      storySecond: row.simBranchId === null ? null : (clocks.get(row.simBranchId) ?? null),
      lastMessageAt: row.lastMessageAt instanceof Date ? row.lastMessageAt.toISOString() : String(row.lastMessageAt),
    })),
  };
}
