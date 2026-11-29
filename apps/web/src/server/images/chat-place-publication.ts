import { and, eq } from "drizzle-orm";
import {
  chatSceneMemorySchema, emptyChatSceneMemory, samePlaceName, withPlaceImage,
} from "@/contracts/turns/chat-scene-memory";
import { parseOr } from "@/lib/parse";
import { characterChats, db } from "../db";
import { imageMeta, type ImageRow, type ImageRowTransaction } from "./asset-storage";

export type ChatPlaceIntent = {
  chatId: string;
  ownerId: string;
  placeName: string;
  sketch: string;
  sketchGeneration: string | null;
};

function placeMemory(raw: unknown) {
  return parseOr(chatSceneMemorySchema, raw, emptyChatSceneMemory(), undefined, "character_chats.scene_memory");
}

function ownedChat(chatId: string, ownerId: string) {
  return and(eq(characterChats.id, chatId), eq(characterChats.ownerId, ownerId));
}

export async function readChatPlaceIntent(chatId: string, ownerId: string, name: string): Promise<ChatPlaceIntent | null> {
  const [chat] = await db().select({ sceneMemory: characterChats.sceneMemory }).from(characterChats)
    .where(ownedChat(chatId, ownerId)).limit(1);
  if (!chat) return null;
  const place = placeMemory(chat.sceneMemory).places.find((entry) => samePlaceName(entry.name, name));
  if (!place?.sketch || place.imageId) return null;
  return { chatId, ownerId, placeName: place.name, sketch: place.sketch, sketchGeneration: place.sketchGeneration ?? null };
}

/** Match the named entry, not the active room: a player can leave while the shot finishes. */
async function lockMatchingPlace(tx: ImageRowTransaction, intent: ChatPlaceIntent, noWait: boolean) {
  const [chat] = await tx.select({ sceneMemory: characterChats.sceneMemory }).from(characterChats)
    .where(ownedChat(intent.chatId, intent.ownerId)).limit(1).for("update", noWait ? { noWait: true } : undefined);
  if (!chat) return null;
  const memory = placeMemory(chat.sceneMemory);
  const place = memory.places.find((entry) => samePlaceName(entry.name, intent.placeName));
  return place && place.sketch === intent.sketch && !place.imageId && (place.sketchGeneration ?? null) === intent.sketchGeneration
    ? memory : null;
}

export async function currentChatPlace(tx: ImageRowTransaction, intent: ChatPlaceIntent): Promise<boolean> {
  return (await lockMatchingPlace(tx, intent, false)) !== null;
}

/** Caller commits this pointer with the sealed file, visible marker and provider cleanup receipt. */
export async function publishChatPlace(tx: ImageRowTransaction, asset: ImageRow): Promise<boolean> {
  if (asset.kind !== "chat_place" || !asset.chatId) return false;
  const { placeName, placeSketch, placeSketchGeneration } = imageMeta(asset.meta);
  if (typeof placeName !== "string" || typeof placeSketch !== "string" ||
      (typeof placeSketchGeneration !== "string" && placeSketchGeneration !== null)) return false;
  const intent = { chatId: asset.chatId, ownerId: asset.ownerId, placeName, sketch: placeSketch, sketchGeneration: placeSketchGeneration };
  const memory = await lockMatchingPlace(tx, intent, true);
  if (!memory) return false;
  const published = withPlaceImage(memory, placeName, asset.id);
  if (published === memory) return false;
  const [updated] = await tx.update(characterChats).set({ sceneMemory: published })
    .where(ownedChat(intent.chatId, intent.ownerId)).returning({ id: characterChats.id });
  return updated !== undefined;
}
