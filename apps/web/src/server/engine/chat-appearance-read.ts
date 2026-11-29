import { readCharacterAppearanceState } from "@/server/authoring/appearance-blurb-read";
import type { ChatAppearanceContext, CharacterChatPromptInput } from "./prompts/character-chat/types";
import { resolveChatAppearanceContext } from "./prompts/character-chat/appearance";

/** The database read is optional; never wait for or call the writing model here. */
export async function readChatAppearanceContext(
  ownerId: string,
  characterId: string,
  input: Pick<CharacterChatPromptInput, "profile" | "state">,
  visibleEquipped: string,
): Promise<ChatAppearanceContext> {
  let saved: Awaited<ReturnType<typeof readCharacterAppearanceState>> = null;
  try {
    saved = await readCharacterAppearanceState(ownerId, characterId);
  } catch {
    // Appearance prose is derived context, not a play prerequisite.
  }
  return resolveChatAppearanceContext(input, saved, visibleEquipped);
}
