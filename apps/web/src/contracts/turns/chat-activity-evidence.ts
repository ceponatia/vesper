import { normalizeChatEvidenceText } from "@/lib/chat-input-evidence";
import { parseMessageSpansWithOffsets } from "@/lib/message-spans";
import {
  activityLanguageIsConditional, activityLanguageIsStandaloneDislike, activityLanguageStartsWithFinish, readActivityLanguage,
} from "./chat-activity-language";
import { readActivityScene } from "./chat-activity-scene";
import { activityLine, type ActivityLine } from "./chat-intimate";
import type { IntimateScope } from "@vesper/simulation-core/contracts/intimate-history";

import type { ActivitySignal } from "./chat-activity-signal";

export type { ActivitySignal } from "./chat-activity-signal";

export interface ActivitySource {
  id: string;
  /** Version of the actual message contents, supplied by the host. */
  version: string;
}

export interface ActivityObservation {
  kind: ActivitySignal;
  channel: "speech" | "narration";
  /** Half-open UTF-16 offsets in the source, never a copy of the utterance. */
  start: number;
  end: number;
}

export interface ActivityEvidence {
  format: 1;
  source: ActivitySource;
  speaker: string;
  listener: string;
  observations: ActivityObservation[];
  /** Only present, attributable and non-conflicting candidates reach the host. */
  signals: ReadonlySet<ActivitySignal>;
  degraded?: "input_too_large" | "malformed" | "unknown_pair";
}

/** Deictic answers and feedback must obtain their referent from the host.
 * Only these candidates name an activity and its physical roles directly. */
export function requestedActivity(evidence: ActivityEvidence): IntimateScope | undefined {
  const { signals, speaker, listener } = evidence;
  if (signals.has("discuss")) return { action: "action.footjob", actor: listener, recipient: speaker };
  if (signals.has("ask")) return { action: "action.sniff_feet", actor: speaker, recipient: listener };
  return undefined;
}

// Preserve the authored meaning of each existing shortcut. They still need
// the same host scope, source and state checks as any equivalent candidate.
const drafts: Record<ActivityLine, ActivitySignal[]> = {
  disclose: ["disclose"], pause: ["support", "close", "together", "private", "pause"],
  ask: ["ask"], footjob: ["discuss"], yes: ["yes"], start: ["start"],
  finish: ["finish", "back"], stop: ["stop"],
};

const reported = /\b(?:remember(?:s|ed)?|recall(?:s|ed)?|quot(?:e|es|ed|ing)|repeats?|read(?:s|ing)? aloud|yesterday|last (?:night|week)|used to (?:say|ask)|once said|in my head|to myself|(?:she|he|they|you) (?:said|says?|asks?|asked|whisper\w*|repl\w*|murmur\w*))\b/iu;
const unreal = /\b(?:what if|imagine|suppose|hypothetically|pretend|dream(?:ing|t)?|fantasi[sz]\w*|if only|i (?:think|wonder|wish) (?:about|to|that|whether|if))\b/iu;
const otherSpeaker = /(?:^|\s)[\p{L}][\p{L}'-]*\s*:|\b(?!I\b|Please\s+ask\b)[\p{Lu}][\p{L}'-]*\s+(?:says?|said|asks?|asked|answers?|answered|whispers?|whispered|replies|replied|murmurs?)\b/u;
const indirectQuote = /\b(?:i (?:think|thought|muse|wonder)|(?:she|he|they|you) answer\w*|to (?:your|the|his|her) question|about the|in reply to|to (?:him|her|them))\b/iu;
const contradiction = /\b(?:not (?:comfortable|ready|willing|sure)|haven't|have not|didn't|did not|i refuse|not anymore|i take it back)\b/iu;
const compoundVeto = /\b(?:not yet|not now|not (?:that|this)|on second thought|never mind|only if|unless|but wait|maybe later|i changed my mind|just kidding|joking|kidding|(?:don't|do not|didn't|did not|won't|wouldn't|can't|cannot|never) (?:agree|want|consent|accept|mean|say|ask|let|start|do))\b/iu;
const quotedAttribution = /\b(?:say|said|ask|asked|tell|told|whisper|whispered|shout|shouted|answer|answered|reply|replied)\b/iu;
const writtenLead = /\b(?:writes?|wrote|written|writing|reads?|reading)\b[^.!?\n]*$/iu;
const writtenFollow = /^\s*(?:is|was) (?:written|printed)\b/iu;
const spokenPhysical = ["start", "close", "support", "rub", "pause", "busy"] as const;
const advances = ["ask", "discuss", "yes", "start", "finish"] as const;

export function vetoesAdvance(signals: ReadonlySet<ActivitySignal>): boolean {
  return signals.has("stop") || signals.has("decline") || signals.has("dislike") ||
    signals.has("rub") || signals.has("apart") || signals.has("public") ||
    signals.has("hold") || signals.has("askFirst") || signals.has("retractAskFirst") || signals.has("retractInterest") ||
    ((signals.has("back") || signals.has("busy")) && !signals.has("finish"));
}

function candidates(observations: ActivityObservation[], uncertain: boolean): Set<ActivitySignal> {
  const signals = new Set(observations.map(o => o.kind));
  const actions = advances.filter(kind => signals.has(kind));
  const interruption = observations.findIndex(o => o.kind === "back" || o.kind === "busy");
  const finish = observations.findIndex(o => o.kind === "finish");
  if (uncertain || actions.length > 1 || (interruption !== -1 && finish > interruption)) signals.add("hold");
  if (vetoesAdvance(signals)) for (const kind of advances) signals.delete(kind);

  if (signals.has("public")) signals.delete("private");
  const contradictory = signals.has("hold") || signals.has("decline");
  if (contradictory || signals.has("dislike")) signals.delete("praise");
  if (contradictory || signals.has("stop") || signals.has("retractInterest")) signals.delete("disclose");
  if (contradictory || signals.has("stop") || signals.has("askFirst")) signals.delete("retractAskFirst");
  if (signals.has("apart") || signals.has("back")) {
    signals.delete("close");
    signals.delete("support");
  }
  return signals;
}

/** Local player input only. These are proposals, never permissions or body facts. */
export function readActivityEvidence(input: {
  source: ActivitySource;
  speaker: string;
  listener: string;
  content: string;
}): ActivityEvidence {
  const { source, speaker, listener, content } = input;
  const observations: ActivityObservation[] = [];
  const base = { format: 1 as const, source, speaker, listener, observations };
  const fail = (degraded: NonNullable<ActivityEvidence["degraded"]>): ActivityEvidence =>
    ({ ...base, observations: [], signals: new Set(), degraded });
  if (!speaker || !listener || speaker === listener || !source.id || !source.version) return fail("unknown_pair");
  if (content.length > 8192) return fail("input_too_large");
  const exact = activityLine(content);
  if (exact) {
    const start = content.length - content.trimStart().length;
    for (const kind of drafts[exact]) observations.push({ kind, channel: "narration", start, end: content.trimEnd().length });
    return { ...base, signals: candidates(observations, false) };
  }

  const spans = parseMessageSpansWithOffsets(content.replace(/[“”]/gu, '"'));
  let uncertain = false;
  for (const [index, span] of spans.entries()) {
    const channel = span.kind;
    if (channel !== "speech" && channel !== "narration") continue;
    if (/[“”"*]|\(\(|\)\)|\p{Cc}(?<![\r\n\t])/u.test(span.text)) return fail("malformed");
    if (channel === "speech") {
      const before = spans[index - 1];
      const after = spans[index + 1];
      const context = [before, after].filter(s => s?.kind === "narration").map(s => s?.text).join(" ");
      if (reported.test(context) || otherSpeaker.test(context) || unreal.test(context) || indirectQuote.test(context) ||
        (before?.kind === "narration" && writtenLead.test(before.text)) || (after?.kind === "narration" && writtenFollow.test(after.text)) ||
        (quotedAttribution.test(context) && /\b(?:if|would|might|could|not|never|didn't|don't|won't)\b/iu.test(normalizeChatEvidenceText(context)))) continue;
    }
    for (const m of span.text.matchAll(/[^\n.!?]+[.!?]*/gu)) {
      const text = normalizeChatEvidenceText(m[0].trim());
      if (!text) continue;
      if (text.length > 640) return fail("input_too_large");
      const start = span.start + m.index + m[0].length - m[0].trimStart().length;
      if (otherSpeaker.test(text) || unreal.test(text) || activityLanguageIsConditional(text)) continue;
      if (reported.test(text)) {
        // “Can we agree that you ask me first?” addresses the listener
        // directly. Recover only the restriction, never affirmative evidence.
        if (/^(?:can|could) we (?:agree|make a rule) that you ask\b/iu.test(text) &&
            readActivityLanguage(text).includes("askFirst")) {
          observations.push({ kind: "askFirst", channel, start, end: start + text.length });
        }
        // A present withdrawal can follow a reference to a past event.
        const current = /,\s*but\s+(.+)$/iu.exec(text)?.[1];
        if (current && readActivityLanguage(current).includes("stop")) {
          observations.push({ kind: "stop", channel, start: start + text.length - current.length, end: start + text.length });
        }
        if (observations.length > 64) return fail("input_too_large");
        continue;
      }
      const wording = channel === "speech" ? text.replace(/,$/u, "") : text;
      const kinds = [...readActivityLanguage(wording), ...readActivityScene(text)];
      // Same-sentence observations share coordinates. Require the finish to
      // lead when the sentence also describes a change in attention or position.
      if (kinds.includes("finish") && (kinds.includes("back") || kinds.includes("busy")) &&
        !activityLanguageStartsWithFinish(wording)) {
        uncertain = true;
      }
      // Quoted predictions or declarations of an action cannot perform it.
      if (kinds.includes("close") && channel === "narration" && /\b(?:you|we|each other|the two of us)\b/iu.test(text)) kinds.push("together");
      if (compoundVeto.test(text) || (contradiction.test(text) && !activityLanguageIsStandaloneDislike(wording))) uncertain = true;
      if (kinds.includes("start") && /\bthem\b/iu.test(text) && !/\b(?:feet|foot)\b/iu.test(text) &&
        (start > 0 || !/\b(?:lean|bend|move|kneel|shift|scoot|come|get)\b/iu.test(text))) uncertain = true;
      for (const kind of kinds) {
        if (channel === "speech" && spokenPhysical.some(physical => physical === kind)) continue;
        observations.push({ kind, channel, start, end: start + text.length });
      }
      if (observations.length > 64) return fail("input_too_large");
    }
  }
  return { ...base, signals: candidates(observations, uncertain) };
}
