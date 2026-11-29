import { createHash } from "node:crypto";
import { and, eq, inArray, sql } from "drizzle-orm";
import {
  actorHasGarmentInstances,
  characterProfileSchema,
  chatGarmentStoreSchema,
  emptyCharacterProfile,
  emptyChatGarmentStore,
  garmentActorForCharacter,
  resolveOutfitPreset,
  validateGarmentStoreBlueprints,
  wornGarmentInstances,
  type CharacterProfile,
} from "@/contracts";
import { appearanceRevisionOf } from "@/contracts/images/appearance-revision";
import { parseOr } from "@/lib/parse";
import { characterChats, characterChatState, characters, chatParticipants, db, items } from "../db";
import { imageMeta, type ImageRow, type ImageRowExecutor } from "../images/asset-storage";
import { chatGarmentLookKey } from "./chat-garment-reads";
import { wornItemIdsSchema } from "./chat-state/store";
import { seededOutfitMarker } from "./chat-outfit-marker";

export interface ChatLookAuthority {
  version: 1;
  fingerprint: string;
}

interface LookTarget {
  chatId: string;
  ownerId: string;
  characterId: string;
}

function fingerprint(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

function profileAppearance(profile: CharacterProfile) {
  return [
    appearanceRevisionOf(profile.attributes), profile.speciesId, profile.heritageId,
    profile.bodyPlanId, profile.intimateRegions, profile.bodyFeatures,
  ];
}

/** The wardrobe resolver reads either the modelled actor, worn definitions, or a healed preset marker. */
function wardrobeItemIds(profile: CharacterProfile, outfit: string, wornIds: readonly string[]): readonly string[] {
  const preset = outfit ? profile.outfits.find((candidate) => seededOutfitMarker(profile, candidate.id) === outfit) ??
    (seededOutfitMarker(profile) === outfit ? resolveOutfitPreset(profile) : undefined) : undefined;
  return [...wornIds, ...(preset?.items ?? [])];
}

/**
 * Compare semantic render inputs, not the age of the chat row. The clock
 * contributes through the actor's garment bands, so reading a new turn does
 * not by itself invalidate an unchanged look. Tuple versions additionally
 * bracket the asynchronous preparation read, but are never persisted as the
 * look's authority: unrelated updates must not invalidate a complete render.
 */
export async function readChatLookAuthority(target: LookTarget, reader: ImageRowExecutor = db(), lock = false) {
  const authorityRows = reader.select({
    profile: characters.profile,
    portraitId: characters.acceptedAvatarImageId,
    memoryGroupId: chatParticipants.memoryGroupId,
    garments: characterChats.garments,
    clockMinutes: characterChats.clockMinutes,
    wornItemIds: characterChatState.wornItemIds,
    outfit: characterChatState.outfit,
    outfitExposed: characterChatState.outfitExposed,
    attributeOverlays: characterChatState.attributeOverlays,
    chatVersion: sql<string>`${characterChats}.xmin::text`,
    characterVersion: sql<string>`${characters}.xmin::text`,
    memberVersion: sql<string>`${chatParticipants}.xmin::text`,
    stateVersion: sql<string>`${characterChatState}.xmin::text`,
  }).from(characterChats)
    .innerJoin(chatParticipants, and(eq(chatParticipants.chatId, characterChats.id), eq(chatParticipants.characterId, target.characterId)))
    .innerJoin(characters, eq(characters.id, chatParticipants.characterId))
    .innerJoin(characterChatState, and(eq(characterChatState.chatId, characterChats.id), eq(characterChatState.characterId, characters.id)))
    .where(and(eq(characterChats.id, target.chatId), eq(characterChats.ownerId, target.ownerId)))
    .limit(1);
  const [row] = await (lock ? authorityRows.for("share", { noWait: true }) : authorityRows);
  if (!row?.portraitId) return null;

  const profile = parseOr(characterProfileSchema, row.profile, emptyCharacterProfile(), undefined, "characters.profile");
  const store = validateGarmentStoreBlueprints(
    parseOr(chatGarmentStoreSchema, row.garments, emptyChatGarmentStore(), undefined, "character_chats.garments"),
    undefined, "character_chats.garments.blueprints",
  );
  const actor = garmentActorForCharacter(target.characterId);
  const worn = wornGarmentInstances(store, actor);
  const modelled = store.seeded && actorHasGarmentInstances(store, actor);
  const wornIds = parseOr(wornItemIdsSchema, row.wornItemIds, [], undefined, "character_chat_state.worn_item_ids");
  const dependencyIds = [...new Set([
    ...wardrobeItemIds(profile, row.outfit, modelled ? [] : wornIds),
    ...(modelled ? worn.flatMap(({ definitionId }) => definitionId ? [definitionId] : []) : []),
  ])];
  const itemRows = reader.select({
    id: items.id,
    name: items.name,
    description: items.description,
    definition: items.definition,
    version: sql<string>`${items}.xmin::text`,
  }).from(items).where(and(eq(items.ownerId, target.ownerId), inArray(items.id, dependencyIds))).orderBy(items.id);
  const definitions = dependencyIds.length ? await (lock ? itemRows.for("share", { noWait: true }) : itemRows) : [];
  const authority: ChatLookAuthority = {
    version: 1,
    fingerprint: fingerprint([
      row.portraitId, row.memoryGroupId, profileAppearance(profile), row.attributeOverlays,
      row.outfit, row.outfitExposed, modelled ? [] : wornIds, modelled, dependencyIds,
      chatGarmentLookKey(store, [actor], row.clockMinutes),
      // These are the descriptive/coverage inputs not represented by the
      // band fingerprint, unrelated cast members and garment cues excluded.
      worn.map(({ id, name, blueprintHash, hairOcclusion }) => [id, name, hairOcclusion, store.blueprints[blueprintHash] ?? null]),
      definitions.map(({ id, name, description, definition }) => [id, name, description, definition]),
    ]),
  };
  return {
    acceptedPortraitId: row.portraitId,
    profile,
    authority,
    capture: fingerprint([
      authority.fingerprint, row.chatVersion, row.characterVersion, row.memberVersion, row.stateVersion,
      definitions.map(({ id, version }) => [id, version]),
    ]),
  };
}

/** Independent of provider/default changes, so the same pending look still resolves its original task. */
export function chatLookRequestKey(
  characterId: string, portraitId: string, lookKey: string, authority: ChatLookAuthority, wardrobeWording: string,
): string {
  return fingerprint([characterId, portraitId, lookKey, authority.fingerprint, wardrobeWording]);
}

/** Caller must keep this short authority read and publication in the same transaction. */
export async function currentChatLook(tx: ImageRowExecutor, asset: Pick<ImageRow, "kind" | "chatId" | "ownerId" | "entityId" | "meta">): Promise<boolean> {
  const { ownerId, chatId, entityId: characterId } = asset;
  const stored = imageMeta(imageMeta(asset.meta).lookAuthority);
  if (asset.kind !== "chat_look" || !chatId || !characterId || stored.version !== 1 || typeof stored.fingerprint !== "string") return false;
  const current = await readChatLookAuthority({ ownerId, chatId, characterId }, tx, true);
  return current?.authority.fingerprint === stored.fingerprint;
}
