import { advanceIntimateHistory } from "@vesper/simulation-core/intimate-history";
import type { ActivityEvidence } from "@/contracts/turns/chat-activity-evidence";
import type { ActivityProof, ChatActivityReceipt } from "@/contracts/turns/chat-intimate";

type Learning = Pick<ActivityProof, "interest" | "askFirst" | "askFirstRevision" | "awaitPlayerRequest" | "feedback">;

/** The caller owns a fresh prepared receipt. The previous one remains the
 * committed version, including the exact event the speaker may be rating. */
export function learnFromExchange(
  receipt: ChatActivityReceipt,
  previous: ChatActivityReceipt | undefined,
  evidence: ActivityEvidence,
  situation: { heard: boolean; immediate: boolean; content: string },
): Learning {
  const { signals, source, speaker, listener } = evidence;
  const prior = previous?.proof;
  const learned: Learning = { interest: prior?.interest, askFirst: prior?.askFirst, askFirstRevision: prior?.askFirstRevision, feedback: prior?.feedback };
  const h = receipt.sniff;
  // Record the restraint on the invitation itself. An unreadable answer
  // or a failed next reply must not let the NPC press again.
  if (prior?.awaitPlayerRequest || (receipt.result === "offer" && receipt.focus === "sniff")) {
    learned.awaitPlayerRequest = true;
  }
  if (!situation.heard || speaker !== h.scope.actor || listener !== h.scope.recipient || source.id !== receipt.guard) {
    return learned;
  }
  const scoped = (!!previous?.sniff.revision && situation.immediate) || signals.has("disclose");
  // A provisional answer can still fail visible-speech verification.
  // Keep the restraint until a verified activity actually completes.
  if (receipt.focus === "sniff" && receipt.result === "finish") {
    delete learned.awaitPlayerRequest;
  }
  if (scoped) {
    if ((signals.has("askFirst") || signals.has("retractAskFirst") || signals.has("retractInterest")) &&
        receipt.result === "idle") receipt.result = "acknowledge";
    if (signals.has("askFirst")) {
      learned.askFirst = source;
      delete learned.askFirstRevision;
    } else if (signals.has("retractAskFirst") && learned.askFirst) {
      learned.askFirstRevision = { original: learned.askFirst, revision: source };
      delete learned.askFirst;
      delete learned.awaitPlayerRequest;
    }
  }

  if (signals.has("retractInterest")) {
    delete learned.interest;
    delete receipt.disclosure;
    if (h.recipient.knowsInterest) {
      receipt.sniff = { ...h, revision: h.revision + 1, recipient: { ...h.recipient, knowsInterest: false } };
    }
    return learned;
  }
  if (receipt.disclosure === source.id && signals.has("disclose")) learned.interest = source;

  // An unrelated turn, an uncommitted ending or a change of scene leaves
  // "that" ambiguous. Never infer a reaction from completion alone.
  const [statement] = evidence.observations;
  if (!statement || evidence.observations.length !== 1) return learned;
  const outside = situation.content.slice(0, statement.start) + situation.content.slice(statement.end);
  if (!/^(?:i (?:say|said|whisper|reply))?[,.!]*$/iu.test(outside.replace(/[“”"]/gu, "").trim())) return learned;
  const experience = signals.has("dislike") ? "negative" : signals.has("praise") ? "positive" : undefined;
  if (!experience || !situation.immediate || previous?.result !== "finish" || previous.focus !== "sniff" ||
      !prior || h.phase !== "completed" || h.revision !== previous.sniff.revision ||
      signals.has("hold") || signals.has("stop") || signals.has("ask") || signals.has("discuss")) return learned;
  const reflected = advanceIntimateHistory(h, {
    ...h.scope, revision: h.revision, adults: true, boundary: false, kind: "reflect", by: speaker, experience,
  });
  if (reflected !== h) {
    receipt.sniff = reflected;
    receipt.result = "acknowledge";
    learned.feedback = { source, event: prior.current };
  }
  return learned;
}
