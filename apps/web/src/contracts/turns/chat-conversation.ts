import { z } from "zod";
import { normalizeChatEvidenceText } from "@/lib/chat-input-evidence";
import { parseMessageSpansWithOffsets } from "@/lib/message-spans";

/** Pending questions count committed story beats, not elapsed story minutes. */
export const CHAT_QUESTION_TURNS = 3;
const QUESTION_MAX = 200;
const MAX_EVIDENCE_CHARS = 12_000;
const conversationModes = ["none", "active", "paused"] as const;
export const conversationSignals = ["addressed", "answered", "ended", "moved_only", "nonverbal", "quiet", "ooc", "unknown"] as const;
export type ConversationSignal = (typeof conversationSignals)[number];
export type ConversationPresence = "present" | "away" | "unknown";

const pendingQuestionSchema = z.object({
  text: z.string().min(1).max(QUESTION_MAX),
  turnsLeft: z.number().int().min(1).max(CHAT_QUESTION_TURNS),
});
type PendingQuestion = z.infer<typeof pendingQuestionSchema>;

const conversationStateSchema = z.object({
  mode: z.enum(conversationModes),
  pending: pendingQuestionSchema.nullable(),
});
export type ConversationState = z.infer<typeof conversationStateSchema>;
export const emptyConversation = (): ConversationState => ({ mode: "none", pending: null });

const conversationReceiptSchema = z.object({
  npcId: z.string().min(1),
  replyId: z.string().min(1),
  guardId: z.string().min(1),
  traceId: z.string().min(1),
  state: conversationStateSchema,
});
export type ConversationReceipt = z.infer<typeof conversationReceiptSchema>;

/** Only the latest commit and the preceding committed state, for latest-turn rollback. */
export const conversationLineageSchema = z.object({
  current: conversationReceiptSchema,
  before: conversationReceiptSchema.nullable(),
});

export type ConversationReason =
  | "confirmed_separation"
  | "direct_address"
  | "recognized_answer"
  | "explicit_end"
  | "still_paused"
  | "ongoing_exchange"
  | "mere_presence"
  | "out_of_character"
  | "presence_unconfirmed";

export interface PreparedConversation {
  state: ConversationState;
  signal: ConversationSignal;
  reason: ConversationReason;
  presence: ConversationPresence;
  /** For suppressing the same question even when this turn already answered it. */
  priorQuestion: string | null;
}

interface ConversationEvidence {
  playerContent: string;
  npcName: string;
  npcAliases?: readonly string[];
  playerName: string;
  presence: ConversationPresence;
  storyteller: boolean;
  moved: boolean;
  otherSpeakersPossible: boolean;
}

const escapeRe = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const namePattern = (names: readonly string[]) =>
  [...new Set(names.map((name) => name.trim()).filter(Boolean))].map(escapeRe).join("|");
const normalizeDialogue = (text: string) => normalizeChatEvidenceText(text).replace(/[“”]/gu, '"');
const cleanText = (raw: string) => raw.replace(/\s+/g, " ").trim();
const normalizedAnswer = (raw: string) =>
  cleanText(raw.normalize("NFKC").toLowerCase()).replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, "");

const EXPLICIT_END = /^(?:(?:let'?s|let us) (?:stop|end|pause) (?:talking|this conversation)|i (?:do not|don't) want to talk|i(?:'m| am) done talking)(?: (?:about this|for now|right now|anymore))?[.!]?$/iu;
const NONVERBAL = /^(?:i|you) (?:nod|shake (?:my|your) head|shrug|wave|gesture|point|motion|give (?:a|her|him|them) (?:a )?nod)\b/iu;
const RHETORICAL = /^(?:who cares|why bother|what(?:’|'| i)s the point|can you believe|you know|wouldn['’]t you|isn['’]t (?:it|that)|don['’]t you think|do i look)\b|(?:^|[,;])\s*(?:right|eh|huh|isn['’]t it|don['’]t you)\?$/iu;
const HYPOTHETICAL = /\b(?:what if|if i were|if you were|suppose|hypothetically|imagine|would [^.?!]{0,100} if)\b/iu;
const REPORTED = /\b(?:recall(?:s|ed)?|remember(?:s|ed)?|repeats?|quotes?|echo(?:es|ed)?|mimics?|mock(?:s|ed)?|reads?|wonder(?:s|ed)?|used to say|once asked|rhetorical(?:ly)?|not (?:serious|a real question))\b/iu;
const QUESTION_START = /^(?:where|when|what|which|who|whose|why|how|can|could|will|would|do|does|did|are|is|have|has|should|may)\b/iu;
const POLAR_START = /^(?:can|could|will|would|do|does|did|are|is|have|has|should|may)\b/iu;

/** Bounded alternatives like "Pasta or leftovers?" and "Would you like tea or coffee?" */
function questionChoices(question: string): string[] {
  const match = /^(?:(?:would|do) you (?:like|want|prefer) )?([\p{L}\p{N}][\p{L}\p{N}' -]{0,36}) or ([\p{L}\p{N}][\p{L}\p{N}' -]{0,36})\?$/iu.exec(question);
  if (!match?.[1] || !match[2]) return [];
  const arms = [match[1], match[2]].map((value) => normalizedAnswer(value).replace(/^(?:the|some) /u, ""));
  return arms.some((value) => /^(?:who|what|when|how|why|is|are|can|do|did|would|should|you|i)\b/u.test(value)) ? [] : arms;
}

function isQuestion(raw: string): boolean {
  const text = cleanText(raw);
  return text.length <= QUESTION_MAX && /^[^!?]+\?$/u.test(text) &&
    !/["“”\[\]<>]/u.test(text) &&
    !RHETORICAL.test(text) && !HYPOTHETICAL.test(text) && !REPORTED.test(text) &&
    (QUESTION_START.test(text) || questionChoices(text).length === 2);
}

function answerMatches(pending: PendingQuestion, spoken: string, isExplicitAnswer: boolean): boolean {
  const answer = normalizedAnswer(spoken);
  if (!answer || /[?]/u.test(spoken) || /^(?:i (?:do not|don't) know|maybe|never mind|why|what|sorry)\b/u.test(answer)) return false;
  const choices = questionChoices(pending.text);
  if (choices.length > 0) {
    return choices.includes(answer.replace(/^(?:i(?:'ll| will) (?:take|have)|i(?:'d| would) (?:like|prefer)|the|some) /u, "")
      .replace(/(?:,? please|,? thanks)$/u, ""));
  }
  if (POLAR_START.test(pending.text)) return /^(?:yes|no)(?:[,.! ]|$)/iu.test(spoken.trim());
  // No semantic inference for open questions: only an explicitly attributed
  // answer with actual quoted content, not a disconnected fragment or gesture.
  return isExplicitAnswer && /^[\p{L}\p{N}]/u.test(answer);
}

export function isOutOfCharacterOnly(content: string): boolean {
  if (content.length > MAX_EVIDENCE_CHARS) return false;
  const spans = parseMessageSpansWithOffsets(normalizeChatEvidenceText(content));
  return spans.length > 0 && spans.every((span) => span.kind === "ooc");
}

interface DirectedSpeech {
  text: string;
  explicitAnswer: boolean;
  minimalImplicit: boolean;
}

function directedPlayerSpeech(input: ConversationEvidence): DirectedSpeech[] {
  const raw = normalizeDialogue(input.playerContent);
  const target = namePattern([input.npcName, ...(input.npcAliases ?? [])]);
  const speaker = namePattern([input.playerName]);
  if (!target || raw.length > MAX_EVIDENCE_CHARS) return [];
  const vocative = new RegExp(`^(?:hey\\s+)?(?:${target})\\s*,\\s*`, "iu");
  const sayTo = new RegExp(`(?:^|[.!?]\\s+)(?:i${speaker ? `|${speaker}` : ""})\\s+(?:(?:ask|asks|tell|tells|answer|answers|reply to|replies to|say to|says to)\\s+(?:${target}))\\s*[, :]*$`, "iu");
  const spans = parseMessageSpansWithOffsets(raw, { playerName: input.playerName, knownNames: [input.npcName] });
  const inWorld = spans.filter((span) => span.kind !== "ooc");
  const onlySpeech = inWorld.length === 1 && inWorld[0]?.kind === "speech";
  return inWorld.flatMap((span): DirectedSpeech[] => {
    if (span.kind === "speech") {
      const quote = Math.max(0, raw.lastIndexOf('"', span.start - 1));
      const lead = raw.slice(Math.max(0, quote - 155), quote).trimEnd();
      const text = cleanText(span.text);
      if (REPORTED.test(lead)) return [];
      if (sayTo.test(lead)) return [{ text, explicitAnswer: /\b(?:answer|answers|reply to|replies to)\b/iu.test(lead), minimalImplicit: false }];
      if (vocative.test(text)) return [{ text: text.replace(vocative, ""), explicitAnswer: false, minimalImplicit: false }];
      if (onlySpeech && !input.otherSpeakersPossible) return [{ text, explicitAnswer: false, minimalImplicit: true }];
    }
    // Bare free text is not dialogue. A written vocative plus a concrete
    // question is a narrow exception; never promote an isolated free-text "yes".
    if (span.kind === "narration" && inWorld.length === 1 && vocative.test(span.text)) {
      const text = span.text.replace(vocative, "").trim();
      if (isQuestion(text) || EXPLICIT_END.test(text)) return [{ text, explicitAnswer: false, minimalImplicit: false }];
    }
    return [];
  });
}

export function prepareConversation(previous: ConversationState, input: ConversationEvidence): PreparedConversation {
  const ooc = isOutOfCharacterOnly(input.playerContent);
  const state = input.presence === "away" && previous.mode === "active"
    ? { ...previous, mode: "paused" as const }
    : previous;
  const priorQuestion = state.pending?.text ?? null;
  let signal: ConversationSignal = "unknown";
  if (ooc) signal = "ooc";
  else if (!input.storyteller && input.presence === "present") {
    const speech = directedPlayerSpeech(input);
    const pending = state.pending;
    if (speech.some(({ text }) => EXPLICIT_END.test(text))) signal = "ended";
    else if (pending && speech.some(({ text, explicitAnswer }) => answerMatches(pending, text, explicitAnswer))) signal = "answered";
    else if (speech.some(({ text, minimalImplicit }) => text && (!minimalImplicit || isQuestion(text)))) signal = "addressed";
  }
  if (signal === "unknown") {
    if (input.moved) signal = "moved_only";
    else if (!input.playerContent.trim()) signal = "quiet";
    else if (!input.storyteller && NONVERBAL.test(input.playerContent.trim())) signal = "nonverbal";
  }
  if (signal === "ooc") return { state: previous, signal, reason: "out_of_character", presence: input.presence, priorQuestion };
  if (signal === "ended") return { state: emptyConversation(), signal, reason: "explicit_end", presence: input.presence, priorQuestion };
  if (signal === "addressed" || signal === "answered") {
    return {
      state: { mode: "active", pending: signal === "answered" ? null : state.pending },
      signal, priorQuestion, reason: signal === "answered" ? "recognized_answer" : "direct_address", presence: input.presence,
    };
  }
  return {
    state, signal, presence: input.presence, priorQuestion,
    reason: input.presence === "away" ? "confirmed_separation"
      : state.mode === "paused" ? "still_paused"
        : input.presence === "unknown" ? "presence_unconfirmed"
          : state.mode === "active" ? "ongoing_exchange" : "mere_presence",
  };
}

/** Never use punctuation alone, unsupported speaker tags, reported quotes, or indirect thought. */
export function attributableQuestion(reply: string, npcName: string, playerName: string): string | null {
  const raw = normalizeDialogue(reply);
  if (raw.length > MAX_EVIDENCE_CHARS) return null;
  const speaker = namePattern([npcName]);
  const recipient = namePattern(["you", playerName]);
  if (!speaker || !recipient) return null;
  const asksPlayer = new RegExp(`(?:^|[.!?]\\s+|\\n)(?:${speaker})\\s+asks?\\s+(?:${recipient})\\s*[, :]*$`, "iu");
  const tag = new RegExp(`^\\s*\\[(?:${speaker})\\](?:\\s*)$`, "iu");
  const vocative = new RegExp(`^(?:${recipient})\\s*,\\s*`, "iu");
  const considered = parseMessageSpansWithOffsets(raw).filter((span) => span.kind === "speech");
  for (const span of considered.reverse()) {
    const quote = Math.max(0, raw.lastIndexOf('"', span.start - 1));
    const before = raw.slice(Math.max(0, quote - 155), quote);
    const beforeOnLine = before.slice(before.lastIndexOf("\n") + 1);
    const text = cleanText(span.text);
    if (REPORTED.test(before)) continue;
    const spoken = text.replace(vocative, "");
    if ((asksPlayer.test(before) || (tag.test(beforeOnLine) && vocative.test(text))) && isQuestion(spoken)) return spoken;
  }
  return null;
}

/** Apply once, and only to a successfully settled story turn. */
export function advanceConversation(
  turn: PreparedConversation,
  reply: string,
  npcName: string,
  playerName: string,
  settledPresence: ConversationPresence,
): ConversationState {
  const { state } = turn;
  if (turn.signal === "ooc") return state;
  if (turn.signal === "ended") return emptyConversation();
  const question = settledPresence === "present" ? attributableQuestion(reply, npcName, playerName) : null;
  const isRepeat = question !== null && turn.priorQuestion !== null &&
    normalizedAnswer(question) === normalizedAnswer(turn.priorQuestion);
  if (question && !isRepeat && state.mode !== "paused") {
    return { mode: "active", pending: { text: question, turnsLeft: CHAT_QUESTION_TURNS } };
  }
  return {
    mode: settledPresence === "away" && state.mode === "active" ? "paused" : state.mode,
    pending: state.pending && state.pending.turnsLeft > 1
      ? { ...state.pending, turnsLeft: state.pending.turnsLeft - 1 }
      : null,
  };
}
