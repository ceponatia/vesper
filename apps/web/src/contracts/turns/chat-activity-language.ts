import {
  hasChatEvidenceIrrealis,
  hasChatEvidenceNegation,
  normalizeChatEvidenceText,
} from "@/lib/chat-input-evidence";
import type { ActivitySignal } from "./chat-activity-evidence";

function whole(shape: string): RegExp {
  return new RegExp(`^(?:${shape})$`, "u");
}

const POLITENESS = String.raw`(?:please(?:, ?| )|hey, )?`;
const EMPHASIS = String.raw`(?:(?:really|quite|very|very much|actually|honestly|definitely|surprisingly|so) )?`;
const FEET = String.raw`(?:bare |uncovered )?(?:feet|foot|toes)`;
const YOUR_FEET = `your ${FEET}`;
const PARTNER_FEET = `(?:your|her|his|their) ${FEET}`;
const SMELL = String.raw`(?:smell|sniff|take a (?:little |quick )?sniff of)`;
const SMELLING = String.raw`(?:smelling|sniffing|taking a (?:little |quick )?sniff of)`;
const SMELL_INTEREST = `${SMELLING} (?:${YOUR_FEET}|(?:people's |bare )?feet)`;
const FEET_INTEREST = `${FEET}|${YOUR_FEET}|foot[- ]focused attention|${SMELL_INTEREST}|(?:being|getting) close to (?:(?:your|a partner's|my partner's) )?${FEET}`;
const NO_TOUCH = String.raw`without (?:touching(?: (?:them|you))?|(?:any |making )?(?:physical )?contact)`;
const NO_CONTACT = `(?:,? ${NO_TOUCH})?`;
const REQUEST = String.raw`(?:could|can|may|might) i|(?:could|can|would) you (?:let me|allow me to)|is it (?:okay|ok|all right|alright) if i|do you mind if i`;
const COURTESY_TAIL = String.raw`(?:,? please)?`;
const BRIEF = String.raw`(?: for a (?:minute|moment|second|sec))?`;
const DISCLOSURE = whole(String.raw`i (?:${EMPHASIS}(?:like|love|enjoy) (?:${FEET_INTEREST})|(?:have|have got) a (?:thing|weakness|soft spot) for (?:${FEET_INTEREST})|have a foot fetish)|i(?:'m| am) ${EMPHASIS}(?:into (?:${FEET_INTEREST})|a fan of (?:${FEET_INTEREST}))|(?:${FEET}|foot[- ]focused attention) (?:is|are) (?:really )?my thing|i(?:'ve| have) always (?:liked|loved|enjoyed) (?:${FEET_INTEREST})`);
const REQUEST_SMELL = whole(String.raw`${POLITENESS}(?:(?:${REQUEST}) ${SMELL} ${YOUR_FEET}${BRIEF}${NO_CONTACT}${COURTESY_TAIL}|i(?:'d| would) like to ${SMELL} ${YOUR_FEET}${BRIEF}${NO_CONTACT},? if (?:that's|that is|it's|it is) (?:okay|ok|all right|alright)(?: with you)?)`);

const FOOTJOB = String.raw`(?:a )?foot[- ]?job`;
const GIVING = String.raw`(?:you )?giving me ${FOOTJOB}`;
const TALK = String.raw`(?:(?:talk|chat) about|discuss)`;
const DISCUSSION = whole(String.raw`${POLITENESS}(?:(?:would|could|can|will) (?:we|you) ${TALK} (?:${GIVING}|${FOOTJOB})|i(?:'d| would) like to ${TALK} (?:${GIVING}|${FOOTJOB})|let's ${TALK} (?:${GIVING}|${FOOTJOB})|would you be (?:open to|comfortable with) (?:talking about|discussing) (?:${GIVING}|${FOOTJOB}))${COURTESY_TAIL}`);

const DIRECTION = String.raw`(?:in|down|closer|close|forward|nearer)`;
const APPROACH = String.raw`(?:(?:lean|bend|kneel|crouch|stoop)(?: ${DIRECTION}){0,2}|(?:move|scoot|shift|come) ${DIRECTION}|get (?:close|closer|nearer))(?: a (?:little|bit))?`;
const NEAR_FEET = String.raw`(?:close to|near|beside|by|over|toward|towards|next to)`;
const SMELL_OBJECT = `(?:${PARTNER_FEET}|them)`;
const SAFE_CONTACT_TAIL = new RegExp(String.raw`(?:,? ${NO_TOUCH}|, (?:keeping my hands to myself|leaving (?:a little |some )?space between us))$`, "u");
const START = whole(String.raw`i (?:(?:${APPROACH}(?: ${NEAR_FEET} ${PARTNER_FEET})? to )?${SMELL} ${SMELL_OBJECT}|${APPROACH} ${NEAR_FEET} ${PARTNER_FEET}(?:,? and |, )(?:i )?(?:breathe in|inhale|sniff)|${APPROACH},? ${SMELLING} ${SMELL_OBJECT})|i(?:'m| am| begin| start) ${SMELLING} ${SMELL_OBJECT}`);

const AGREEMENT = String.raw`(?:yes|yeah|yep|sure|absolutely|okay|ok|all right|alright)`;
const AGREEMENT_CLAUSE = String.raw`(?:i (?:agree(?: to (?:that|it|that offer|your offer))?|accept (?:it|your offer|that offer)|want (?:that|to do that))|i(?:'d| would) like (?:that|to do that)|i(?:'m| am) (?:okay|ok|comfortable|happy) with that|(?:that )?sounds (?:good|great)|let's do (?:it|that))`;
const ASSENT = String.raw`(?:${AGREEMENT}(?:,? (?:please|${AGREEMENT_CLAUSE}))?|${AGREEMENT_CLAUSE})`;
const YES = whole(String.raw`${ASSENT}(?:,? (?:but )?(?:no touching|no contact|${NO_TOUCH}))?`);
const HOLD = whole(String.raw`(?:(?:maybe|perhaps)(?: later| (?:some|another) time)?|not (?:yet|right now|now)|(?:wait|hold on|hang on)${COURTESY_TAIL}|i(?:'m| am) not (?:sure|ready)(?: yet| about (?:it|this|that))?|i (?:don't|do not) know(?: yet)?|i need (?:more time|to think(?: about (?:that|it))?)|let me think(?: about (?:that|it))?)`);
const QUALIFIED_YES = new RegExp(String.raw`^${ASSENT},? (?:only if|if|unless|as long as|when|provided|but|maybe|perhaps)\b`, "u");
const REDIRECT = String.raw`(?:do something else|change the subject|talk about something else|watch (?:the |a )?(?:movie|film|show)|(?:go back to|keep) watching (?:it|this|the (?:movie|film|show)))`;
const DECLINE = whole(String.raw`(?:no|nope|nah)(?:,? (?:thanks|thank you))?|i(?:'d| would) rather (?:not(?: do (?:it|that|this))?|(?:just )?${REDIRECT}(?: instead)?)|i(?:'ll| will) pass(?: on (?:that|this|it))?|i (?:decline|don't accept) (?:that|your|the) offer`);

const BEFORE_ACTIVITY = String.raw`before (?:you (?:offer|start|do) (?:this|that|it)|we (?:do (?:this|that|it)|start(?: things like this)?)|(?:doing )?(?:anything|something) like (?:this|that))`;
const ASK_ME = String.raw`(?:ask(?: me| my permission)?|check with me) (?:first(?: ${BEFORE_ACTIVITY})?|${BEFORE_ACTIVITY}|(?:every|each) time(?: ${BEFORE_ACTIVITY})?)`;
const STANDING = String.raw`(?:from now on|in (?:the )?future|going forward|every time|each time)`;
const ASK_FIRST = whole(String.raw`(?:(?:(?:${STANDING},? )?${POLITENESS}|i (?:want|need) you to |i(?:'d| would) (?:rather|prefer that) you |(?:could|can|would) you )(?:always )?${ASK_ME}|i (?:prefer|want) to be asked first)(?:,? ${STANDING})?`);

const EVENT_REF = `(?:it|that|this|what (?:we just did|just happened)|that (?:experience|moment)|${SMELLING} ${YOUR_FEET})`;
const PAST_EVALUATION = `(?:${EVENT_REF} (?:felt|was))`;
const PRAISE = whole(String.raw`i ${EMPHASIS}(?:liked|loved|enjoyed|appreciated|had fun with) ${EVENT_REF}(?: a lot)?|${PAST_EVALUATION} ${EMPHASIS}(?:good|great|nice|lovely|wonderful|pleasant|fun|enjoyable|amazing)`);
const DISLIKE = whole(String.raw`i ${EMPHASIS}(?:did(?:n't| not) (?:like|enjoy)|disliked|hated) ${EVENT_REF}|${PAST_EVALUATION} ${EMPHASIS}(?:bad|unpleasant|uncomfortable|awful|terrible|not (?:good|nice|pleasant|enjoyable))`);

const FINISH = whole(String.raw`(?:i finish(?: (?:up|${SMELLING} ${SMELL_OBJECT}))?|i(?:'m| am) (?:finished|all done|done now|done ${SMELLING} ${SMELL_OBJECT})|i(?:'ve| have) (?:had my fill|finished))(?:,? and (?:i )?(?:sit|lean|settle) back)?`);
const END_REF = String.raw`(?: (?:this|that|it|here|now|for now|for today|for tonight|for a (?:minute|moment|second|sec)))?`;
const STOP_VERB = String.raw`(?:stop|pause|take a break|leave it(?: there| at that)?|call it(?: here| a day| a night)?|end this)`;
const CONTINUE = String.raw`(?:keep going|continue|do (?:it|this|that))`;
const SPACE = String.raw`(?:a break|a moment|a second|some space)`;
const STOP = whole(String.raw`${POLITENESS}(?:(?:let's |(?:can|could|would|should) (?:we|you) )?${STOP_VERB}${END_REF}|i (?:(?:want|need) (?:us |you )?to ${STOP_VERB}${END_REF}|need ${SPACE}|(?:don't|do not) want (?:us |you )?to ${CONTINUE}|(?:don't|do not) want to ${SMELL} ${SMELL_OBJECT}|stop(?: ${SMELLING} ${SMELL_OBJECT})?${END_REF})|i(?:'ve| have) changed my mind(?: about (?:it|this|that))?|don't(?: ${CONTINUE})?|give me ${SPACE}|(?:i think )?that(?:'s| is) enough(?: for (?:now|today|tonight))?|enough|no more|i(?:'m| am) (?:done|uncomfortable|not comfortable(?: with (?:it|this|that))?))${COURTESY_TAIL}`);
const DISENGAGE = whole(String.raw`i (?:(?:pull|draw)(?: my (?:head|face))? (?:away|back)|(?:move|step|lean|shift|scoot|back|turn) (?:away|back|off)|take a step back|turn my (?:head|face) away)(?: from (?:you|${PARTNER_FEET}))?(?: (?:a little|slowly|slightly))?|i (?:shake my head(?: no)?|put (?:some )?distance between us)`);

const CLAUSE_BREAK = /,?\s+\b(?:but|yet|and(?: then)?|so(?= i\b))\s+|[;—]\s*|,\s+(?=(?:i\b|let's\b|(?:can|could|would|should) (?:we|i)\b|please\b|stop\b|no\b|yes\b|not\b))/u;
const CONDITIONAL_LEAD = /^(?:if|unless|assuming|suppose|imagine|pretend|as if|in case|when)\b/u;
const REQUEST_TO_CONTINUE = /^(?:(?:no|wait),? )?(?:please )?(?:don't|do not) (?:stop|pause|pull back|pull away)\b/u;

function readClause(clause: string, question: boolean): ActivitySignal | undefined {
  if (STOP.test(clause) || (!question && DISENGAGE.test(clause))) return "stop";
  if (!question && DECLINE.test(clause)) return "decline";
  if (HOLD.test(clause)) return "hold";
  if (REQUEST_SMELL.test(clause)) return "ask";
  if (DISCUSSION.test(clause)) return "discuss";
  if (ASK_FIRST.test(clause)) return "askFirst";
  if (question) return undefined;
  if (YES.test(clause)) return "yes";
  if (DISLIKE.test(clause)) return "dislike";
  if (PRAISE.test(clause)) return "praise";
  if (DISCLOSURE.test(clause)) return "disclose";
  if (FINISH.test(clause)) return "finish";

  const action = clause.replace(SAFE_CONTACT_TAIL, "");
  if (!hasChatEvidenceNegation(action) && !hasChatEvidenceIrrealis(action) && START.test(action)) return "start";
  return undefined;
}

function closesActivity(signal: ActivitySignal | undefined): signal is "stop" | "decline" | "hold" | "finish" {
  return signal === "stop" || signal === "decline" || signal === "hold" || signal === "finish";
}

/**
 * Read one attributed player sentence for candidate intent. Scope for any
 * deictic object, answer, or feedback is resolved against the receipt by the
 * caller. Conditional or unresolved compound assent never grants permission.
 */
export function readActivityLanguage(text: string): ActivitySignal[] {
  const question = /\?[.!?]*$/u.test(text.trimEnd());
  const sentence = normalizeChatEvidenceText(text).toLowerCase().trim().replace(/[.!?]+$/u, "")
    .replace(/\s+/gu, " ").replace(/^(?:well|honestly|actually|um|uh), /u, "");
  const wholeSignal = readClause(sentence, question);
  if (wholeSignal !== undefined) return [wholeSignal];
  if (CONDITIONAL_LEAD.test(sentence) || REQUEST_TO_CONTINUE.test(sentence)) return [];

  const clauses = sentence.split(CLAUSE_BREAK);
  const signals = clauses.map((clause, index) => readClause(clause.trim(), question && index === clauses.length - 1));
  if (QUALIFIED_YES.test(sentence)) return [...new Set<ActivitySignal>(["hold", ...signals.filter(closesActivity)])];
  if (signals.some(signal => signal === undefined)) return [...new Set(signals.filter(closesActivity))];
  return [...new Set(signals.filter(signal => signal !== undefined))];
}
