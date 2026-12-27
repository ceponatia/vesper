import { requestedActivity, type ActivityEvidence } from "@/contracts/turns/chat-activity-evidence";
import { initialActivity, type ActivityLine, type ChatActivityReceipt } from "@/contracts/turns/chat-intimate";
import { activityAnswer, type VisibleOffer } from "./chat-activity-answer";
import type { projectActivityContext } from "./chat-activity-context";
import { activitySpeechInstruction, visibleActivityReply } from "./chat-activity-visible";
import { activityDirection, activityOpen, expireActivity, prepareActivity, type ActivityTurn } from "./chat-intimate";

type Receipt = ChatActivityReceipt;
type NaturalTurn = Omit<ActivityTurn, "context" | "line" | "withdrawal"> & {
  content: string;
  evidence: ActivityEvidence;
  scene: ReturnType<typeof projectActivityContext>;
  offer?: VisibleOffer;
  competingQuestion?: boolean;
  recipientPossessive?: "her" | "his" | "their";
};

function namesRecipient(turn: NaturalTurn) {
  const observed = turn.evidence.observations.find(o => o.kind === "start");
  if (!observed || observed.channel !== "narration") return false;
  const sentence = turn.content.slice(observed.start, observed.end);
  const targets = [...sentence.matchAll(/\b(your|her|his|their) (?:bare |uncovered )?(?:feet|foot|toes)\b/giu)].map(m => m[1]?.toLowerCase());
  if (new Set(targets).size > 1) return false;
  const target = targets[0];
  if (target === "your") return true;
  // A pronoun can point back to one freshly accepted proposal, never
  // through an intervening topic or a new named object.
  return turn.previous?.result === "accept" && turn.previous.focus === "sniff" &&
    sentence === turn.content.trim() && (target ? target === turn.recipientPossessive : /\bthem\b/iu.test(sentence));
}

export function naturalActivityDirection(receipt: Receipt) {
  if (receipt.result === "acknowledge" && !receipt.line) {
    return "Acknowledge what the player just said in character. Do not propose, infer agreement or start anything.";
  }
  const direction = activityDirection(receipt);
  if (!direction) return undefined;
  return [direction, activitySpeechInstruction(receipt)].filter(Boolean).join(" ");
}

/** The model can fail to express an offer. It can never add a new decision. */
export function verifyActivitySpeech(receipt: Receipt, reply: string, npcName?: string): Receipt {
  if (visibleActivityReply(receipt, reply, npcName)) return receipt;
  return { ...expireActivity(receipt), result: "ask", cue: undefined, lead: undefined };
}

/** Only a decision about the activity owns the reply. Merely reading context
 * or waiting through ordinary dialogue must leave normal settlement intact. */
export function ownsActivityReply(receipt: Receipt): boolean {
  return receipt.result !== "idle" && (receipt.result !== "wait" || !!receipt.line);
}

/** The host supplies the authenticated pair, verified sources and projected
 * situation. The same reducer handles both free text and composer drafts. */
export function prepareNaturalActivity(turn: NaturalTurn): Receipt {
  const { evidence, scene, previous, partner, npc, guard } = turn;
  const { signals } = evidence;
  const scoped = evidence.speaker === partner && evidence.listener === npc && evidence.source.id === guard &&
    (!previous || (previous.sniff.scope.actor === partner && previous.sniff.scope.recipient === npc));
  if (!scoped) return { ...initialActivity(partner, npc, guard), result: "wait" };
  const open = previous && activityOpen(previous);
  const history = previous?.[previous.focus];
  const offered = history?.phase === "pending" && history.proposer === npc;
  const answer = offered && previous ? activityAnswer({
    previous, evidence, content: turn.content, offer: turn.offer,
  }) : undefined;
  const withdrawal = !!open && (signals.has("stop") || answer === "decline" ||
    (!offered && signals.has("dislike")));
  const request = requestedActivity(evidence);
  const opening = scene.opening && !open && !turn.competingQuestion && !turn.content.includes("?") &&
    !previous?.proof?.askFirst && !previous?.proof?.awaitPlayerRequest && previous?.sniff.actor.experience !== "negative" &&
    !signals.has("yes") && !signals.has("start") && !signals.has("praise") && !signals.has("finish");
  const switching = open && request && request.action !== history?.scope.action;
  const finish = signals.has("finish") && history?.phase === "underway";
  // A voluntary ending may describe the subsequent step back in the same
  // sentence. It still needs the original support and fresh body evidence.
  const line: ActivityLine | undefined = withdrawal ? "stop"
    : answer === "yes" ? "yes"
    : finish ? "finish"
    : request ? request.action === "action.footjob" ? "footjob" : "ask"
    : signals.has("start") && namesRecipient(turn) ? "start"
    : signals.has("disclose") && !open ? "disclose"
    : opening ? "pause" : undefined;
  const context = finish && scene.ending ? scene.ending : scene.context;
  const invalidated = !scene.available || !!evidence.degraded ||
    (!!open && !history?.condition && (
      !context.privacy || (previous?.focus === "sniff" && (!context.close || !context.support || !turn.facts.feetBare)) ||
      (!offered && (signals.has("hold") || signals.has("decline"))) || signals.has("askFirst") || signals.has("retractInterest")
    ));
  const receipt = prepareActivity({
    ...turn, line, withdrawal, context, previous: switching && previous ? expireActivity(previous) : previous,
    present: turn.present && scene.available, reset: turn.reset || invalidated,
  });
  if (withdrawal || receipt.result === "stop") return receipt;
  if (offered && answer !== "yes" && !switching) {
    // An invitation has a single response window. Silence and changing
    // the subject do not create a lasting refusal.
    return { ...expireActivity(receipt), result: answer === "clarify" ? "ask" : "idle" };
  }
  return receipt;
}
