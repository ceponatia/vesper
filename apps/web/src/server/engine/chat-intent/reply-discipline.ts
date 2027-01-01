/* Reply cadence and character attribution from the existing reply window. */

import { parseMessageSpans } from "@/lib/message-spans";
import { escapeRegExp } from "./text-matches";

/**
 * True when the character's reply ends on a DIALOGUE question — its last non-empty span is
 * speech (or a texted comms line) whose text ends with "?". A mid-reply question that the
 * reply then moves past (a trailing action/narration span) does NOT count, and neither does
 * a narrated rhetorical question outside quotes. Uses the shared span parser, never a fresh
 * regex. Pure.
 */
export function replyEndsInQuestion(reply: string): boolean {
  const spans = parseMessageSpans(reply).filter((s) => s.text.trim().length > 0);
  const last = spans.at(-1);
  if (!last || (last.kind !== "speech" && last.kind !== "comms")) return false;
  return last.text.trim().endsWith("?");
}

/** Recurring intimate check-in solicitations ("does that feel good?", "is this okay?"). */
const CHECK_IN_RE =
  /\b(?:doing (?:this|it) (?:right|okay|ok)|does (?:that|this|it) feel|feels? (?:good|okay|ok|right|nice|alright)\b|is (?:this|that|it) (?:okay|ok|alright|too much|too fast|good)|do you (?:like|want) (?:this|that|it)|want me to (?:keep|stop|continue|slow|go on)|should i (?:keep|stop|continue|slow)|are you (?:okay|ok|alright)|you okay)\b/i;

/** True when the reply carries a check-in-question solicitation (the intimate "am I doing this right?" habit). */
export function isCheckInReply(reply: string): boolean {
  return CHECK_IN_RE.test(reply ?? "");
}

/**
 * The one-turn reply-discipline gate notes (deliverable D): a pure read of the last 1–2
 * assistant replies in the window. Two cheap steers, joined with newlines ("" when neither
 * fires):
 * - **Hook cadence** — the last TWO replies both ended on a dialogue question ⇒ vary the
 *   ending this turn (break the "interview mode" streak).
 * - **Intimate check-in** — an intimate beat AND the previous reply solicited a check-in ⇒
 *   suppress the repeated "does that feel good?" habit for one turn.
 * Rendered by the route into the volatile tail; never persisted into history.
 */
export function buildChatReplyGates(args: {
  recentReplies: readonly string[];
  intimate: boolean;
  name: string;
}): string {
  const recent = args.recentReplies.filter((r) => r.trim().length > 0);
  const lines: string[] = [];
  const lastTwo = recent.slice(-2);
  if (lastTwo.length === 2 && lastTwo.every(replyEndsInQuestion)) {
    lines.push(
      "Your recent replies ended in questions — end this one differently unless the moment truly demands one.",
    );
  }
  const prev = recent.at(-1);
  if (args.intimate && prev && isCheckInReply(prev)) {
    lines.push(
      `No check-in questions this turn — show ${args.name}'s experience through action and involuntary sound, not solicitation.`,
    );
  }
  return lines.join("\n");
}

/**
 * Deterministic mention/spoken-to stamping:
 * does this text name the character — display name or an authored alias — as a
 * whole word, case-insensitively? The activity-recency signal's cheap half; the
 * archivist's presence read is the confirming half.
 */
export function mentionsCharacter(text: string, name: string, aliases: readonly string[] = []): boolean {
  const needles = [name, ...aliases].map((n) => n.trim()).filter((n) => n.length > 1);
  if (!text || !needles.length) return false;
  return needles.some((needle) => new RegExp(`(?:^|[^\\p{L}\\p{N}])${escapeRegExp(needle)}(?:[^\\p{L}\\p{N}]|$)`, "iu").test(text));
}

/** Did the reply give this character a tagged spoken line (`[Name] "…"`)? */
export function spokeInReply(reply: string, name: string): boolean {
  const trimmed = name.trim();
  if (!reply || !trimmed) return false;
  return new RegExp(`\\[${escapeRegExp(trimmed)}\\]`, "i").test(reply);
}
