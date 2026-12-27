import type { ActivityEvidence } from "@/contracts/turns/chat-activity-evidence";
import { readActivityLanguage } from "@/contracts/turns/chat-activity-language";
import type { ChatActivityReceipt } from "@/contracts/turns/chat-intimate";
import { normalizeChatEvidenceText } from "@/lib/chat-input-evidence";
import { parseMessageSpans } from "@/lib/message-spans";
import { visibleActivityReply } from "./chat-activity-visible";

/** The host verifies the predecessor, content versions and current displayed take. */
export interface VisibleOffer {
  reply: string;
  revision: number;
  guard: string;
  sameScene: boolean;
  currentTake: boolean;
  immediate: boolean;
  npcName?: string;
}

const delivery = /^(?:i (?:say|reply|answer|whisper|murmur|smile|nod|grin)[,.!]?|[,.!])$/iu;
const limit = /[.!]\s+(no touching|no contact|without touching(?: them| you)?)[.!]*$/iu;

function wholeAnswer(content: string): string | undefined {
  const spans = parseMessageSpans(content.replace(/[“”]/gu, '"'));
  const speech = spans.filter(span => span.kind === "speech");
  if (!speech.length && spans.length === 1 && spans[0]?.kind === "narration") return spans[0].text;
  if (speech.length === 1 && spans.every(span => span.kind === "speech" ||
    (span.kind === "narration" && delivery.test(span.text)))) return speech[0]?.text.replace(/,$/u, "");
  return undefined;
}

export function activityAnswer(input: {
  previous: ChatActivityReceipt;
  evidence: ActivityEvidence;
  content: string;
  offer: VisibleOffer | undefined;
}): "yes" | "decline" | "clarify" | undefined {
  const { previous, evidence, content, offer } = input;
  const history = previous[previous.focus];
  if (history.phase !== "pending" || evidence.degraded) return undefined;

  const whole = wholeAnswer(content);
  const answer = whole && normalizeChatEvidenceText(whole).replace(limit, ", $1.");
  // Keep a leading answer as grounds for clarification even when a condition,
  // competing beat, or question means the full input cannot settle the offer.
  const opening = whole ? readActivityLanguage(whole.split(/[,:;—.!?\n]/u, 1)[0] ?? "") : [];
  const attempted = opening.some(kind => kind === "yes" || kind === "decline" || kind === "hold") ||
    evidence.observations.some(({ kind }) => kind === "yes" || kind === "decline" || kind === "hold");
  if (!attempted) return undefined;
  if (!answer || /[?\n]|[.!]\s|[;:—]/u.test(answer)) return "clarify";

  const signals = readActivityLanguage(answer);
  const yes = signals.length === 1 && signals[0] === "yes" && evidence.signals.has("yes") &&
    evidence.observations.every(({ kind }) => kind === "yes");
  // The language reader can recover a "no" from a compound sentence for
  // safety. A durable refusal needs a complete answer without another clause.
  const decline = signals.length === 1 && signals[0] === "decline" && evidence.signals.has("decline") &&
    !/,|\b(?:and|but|so|yet)\b/iu.test(answer.replace(/,(?= (?:thanks|thank you)[.!]*$)/iu, "")) &&
    evidence.observations.every(({ kind }) => kind === "decline");
  if (!yes && !decline) return "clarify";

  const { speaker, listener } = evidence;
  const sniff = previous.focus === "sniff";
  const { actor, recipient, action } = history.scope;
  if (previous.result !== "offer" || history.proposer !== listener || history.condition ||
    actor !== (sniff ? speaker : listener) || recipient !== (sniff ? listener : speaker) ||
    action !== (sniff ? "action.sniff_feet" : "action.footjob") ||
    !offer?.sameScene || !offer.currentTake || !offer.immediate ||
    offer.guard !== previous.guard || offer.revision !== history.revision ||
    !visibleActivityReply(previous, offer.reply, offer.npcName)) return "clarify";
  return yes ? "yes" : "decline";
}
