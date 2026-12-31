import { and, eq } from "drizzle-orm";
import { worldCharacterImportValuesSchema } from "@/contracts/world/character-import";
import { characters, db, worldCharacterRevisions } from "@/server/db";
import type { SimTx } from "./simulation/trigger-projector";

/** Only provisioning and an explicit import may resolve a Library source. */
export async function readLibrarySource(reader: Pick<SimTx, "select">, ownerId: string, sourceId: string) {
  const [row] = await reader.select({
    id: characters.id, name: characters.name, profile: characters.profile, tags: characters.tags,
    avatarImageId: characters.avatarImageId, acceptedAvatarImageId: characters.acceptedAvatarImageId,
    chatModel: characters.chatModel, revision: characters.authoringRevision,
  }).from(characters).where(and(eq(characters.id, sourceId), eq(characters.ownerId, ownerId))).for("share");
  if (!row) return { status: "source_missing" } as const;
  const parsed = worldCharacterImportValuesSchema.safeParse(row);
  if (!parsed.success) return { status: "source_invalid" } as const;
  return { status: "ready", character: { ...row, ...parsed.data, scope: "library" as const } } as const;
}

export type LibrarySource = Extract<Awaited<ReturnType<typeof readLibrarySource>>, { status: "ready" }>["character"];

/** Resume from the original seed even if creation stopped before the chat was linked. */
export async function resolveWorldSeed(ownerId: string, sourceId: string, branchId: string, actorId: string) {
  const [seed] = await db().select().from(worldCharacterRevisions).where(and(
    eq(worldCharacterRevisions.branchId, branchId), eq(worldCharacterRevisions.actorId, actorId),
    eq(worldCharacterRevisions.sequence, 0), eq(worldCharacterRevisions.ownerId, ownerId),
  ));
  if (!seed) return readLibrarySource(db(), ownerId, sourceId);
  const parsed = worldCharacterImportValuesSchema.safeParse(seed);
  if (!parsed.success || seed.sourceId !== sourceId) return { status: "source_invalid" } as const;
  return { status: "ready", character: { ...parsed.data, scope: "seed", id: sourceId,
    chatModel: seed.chatModel, avatarImageId: seed.avatarImageId, acceptedAvatarImageId: seed.acceptedAvatarImageId } } as const;
}

export async function saveWorldSeed(
  tx: SimTx, ownerId: string, branchId: string, actorId: string,
  source: Extract<Awaited<ReturnType<typeof resolveWorldSeed>>, { status: "ready" }>["character"],
) {
  await tx.insert(worldCharacterRevisions).values({
    branchId, actorId, ownerId, sequence: 0, sourceId: source.id, name: source.name,
    profile: source.profile, tags: source.tags, avatarImageId: source.avatarImageId,
    acceptedAvatarImageId: source.acceptedAvatarImageId, chatModel: source.chatModel, provenance: "creation",
  }).onConflictDoNothing();
}
