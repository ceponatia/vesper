import { log } from "../log";
import { enqueueJob } from "./jobs";

/**
 * Enqueue-only half of the chat reference-image jobs
 * — split from the handlers (`chat-reference-images.ts`) so the exchange finalizer
 * (`chat-state/finalize-enqueue.ts`) can fire them without a chat-state ↔ handler import cycle.
 * The job's asset reservation deduplicates exact intent, not a whole chat.
 */

export interface EnqueueChatLookArgs {
  chatId: string;
  characterId: string;
  retryOnly?: boolean;
}

/** Enqueue a look mint (outfit/appearance changed). A lost enqueue re-fires on the next change. */
export async function enqueueChatLookImage(args: EnqueueChatLookArgs): Promise<void> {
  try {
    await enqueueJob({ type: "chat_look_image", payload: { ...args }, chatId: args.chatId });
  } catch (err) {
    log.warn("chat_look", "failed to enqueue look image", {
      chatId: args.chatId,
      error: err instanceof Error ? err.message : String(err),
    });
  }
}

export interface EnqueueChatPlaceArgs {
  chatId: string;
  characterId: string;
  placeName: string;
}

/** Enqueue a place mint (first render in a sketched place). A lost enqueue re-fires on the next render there. */
export async function enqueueChatPlaceImage(args: EnqueueChatPlaceArgs): Promise<void> {
  try {
    await enqueueJob({ type: "chat_place_image", payload: { ...args }, chatId: args.chatId });
  } catch (err) {
    log.warn("chat_place", "failed to enqueue place image", {
      chatId: args.chatId,
      error: err instanceof Error ? err.message : String(err),
    });
  }
}
