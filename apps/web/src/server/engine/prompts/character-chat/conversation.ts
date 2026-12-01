import type { PreparedConversation } from "@/contracts/turns/chat-conversation";
import { fenceUntrusted } from "../untrusted";

/** Binding, per-turn guidance; keeps the cache prefix byte-stable. */
export function renderConversationDirective(
  { state, signal, presence }: PreparedConversation,
  characterName: string,
  playerName: string | undefined,
): string {
  const lines = [
    "Conversation this turn: do not invent the player's words or answer on their behalf. Start with the actual scene, never a placeholder.",
  ];
  if (signal === "ooc") {
    lines.push("This is out of character, not audible dialogue. Do not treat it as an in-world answer or a new question.");
    return lines.join("\n");
  }
  if (signal === "ended") {
    lines.push("The player ended this conversation. Let the character return to their activity; do not revive the exchange.");
  } else if (signal === "addressed") {
    lines.push("The player addressed the character. Respond to what they said; a gesture or deliberate silence can be the response when it fits. Give a known answer to a clear question directly, without a filler follow-up.");
  } else if (signal === "answered") {
    lines.push("The player answered the pending question. Acknowledge it naturally, with words or action if needed. Do not ask it again.");
  } else if (state.mode === "paused" || presence === "away") {
    lines.push("The exchange is paused or the speakers are apart. Arrival, proximity, or silence does not restart it. Keep the current scene and do not repeat any unanswered question.");
  } else if (state.mode === "active") {
    lines.push("Keep the existing topic available from history. A move or silence does not require another line. Continue the action naturally without reopening a question just to fill the beat.");
  } else {
    lines.push("No conversation is established. Let the character keep doing what they were doing without an automatic greeting or filler. Start speech only for a concrete reason in the scene, such as a real warning.");
  }
  if (presence === "unknown") {
    lines.push("The player's movement alone does not establish that the character followed, is in earshot, or is being addressed.");
  }
  if (state.pending && state.mode === "active" && presence === "present") {
    lines.push("One question is still unanswered. Let it remain unanswered if the player hasn't answered; do not repeat it or invent their answer.");
    lines.push(fenceUntrusted("pending question, for continuity only", state.pending.text));
  } else if (state.pending) {
    lines.push("A previous question is unresolved; do not repeat it or assume the player answered.");
  }
  if (playerName) {
    lines.push(`If a new question genuinely needs the player's answer, use your normal speaker tag and clearly address them, e.g. [${characterName}] "${playerName}, which way did they go?"`);
  }
  return lines.join("\n");
}
