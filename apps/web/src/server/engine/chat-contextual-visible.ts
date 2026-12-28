import type { ContextualState } from "@vesper/simulation-core/activities";
import {
  contextualSpeechSchema, renderContextualSpeech, type ContextualSpeech,
} from "@/contracts/turns/chat-contextual-speech";

export function contextualRequiresSpeech({ choice, commitment }: ContextualState): boolean {
  return choice === "act" || choice === "offer" ||
    (choice === "respond" && !!commitment && ["conditional", "accepted", "started"].includes(commitment.phase));
}

export function contextualSpeech(state: ContextualState, voice: ContextualSpeech["voice"] = "plain"): ContextualSpeech | undefined {
  const { commitment, npc, player, choice } = state;
  if (!contextualRequiresSpeech(state)) return undefined;
  const participants = { speaker: npc, audience: player, voice };
  if (choice === "act") {
    const held = state.physical.find(p => p.holder === npc && p.source.id === state.source.id);
    return renderContextualSpeech({
      ...participants, proposition: `self:${state.source.id}`, action: held?.object, phase: "self", conditions: [],
    });
  }
  if (!commitment || commitment.speaker !== npc || commitment.recipient !== player ||
      (choice === "offer") !== (commitment.phase === "offered")) return undefined;
  return renderContextualSpeech({
    ...participants, proposition: commitment.id, action: commitment.action,
    phase: commitment.phase, conditions: commitment.conditions,
  });
}

// A standalone quote is attributed to the sole NPC by the Chat renderer.
// Bound the surrounding prose too. A second voice, a narrated player answer,
// an altered scope or a contradictory aside invalidates the whole proof.
const frames = ["A smile flickers.", "A moment passes.", "A quiet breath."];

export function contextualDirection(act: ContextualSpeech): string {
  return [
    "Use this protected line of character dialogue on its own line, exactly as written:",
    act.line,
    `Optionally precede it with ONE of these sentences on its own line: ${frames.join(" / ")}`,
    "Write nothing else. Leave the player's response and actions to them.",
  ].join("\n");
}

export function contextualVisible(act: ContextualSpeech, reply: string): boolean {
  if (!contextualSpeechSchema.safeParse(act).success) return false;
  const lines = reply.trim().split(/\r?\n/u).map(line => line.trim()).filter(Boolean);
  return lines.pop() === act.line && (lines.length === 0 || (lines.length === 1 && frames.includes(lines[0] ?? "")));
}
