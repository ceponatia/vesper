import {
  hasChatEvidenceIrrealis,
  hasChatEvidenceNegation,
  normalizeChatEvidenceText,
} from "@/lib/chat-input-evidence";
import type { ActivitySignal } from "./chat-activity-signal";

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
const NO_LONGER = String.raw`(?:don't|do not|no longer)`;
const ANYMORE = String.raw`(?: any ?more)?`;
const RETRACT_INTEREST = whole(String.raw`i (?:${NO_LONGER} (?:like|enjoy) (?:${FEET_INTEREST})|${NO_LONGER} have (?:a thing for (?:${FEET_INTEREST})|a foot fetish))${ANYMORE}|i(?:'m| am) (?:not|no longer) ${EMPHASIS}(?:into|a fan of) (?:${FEET_INTEREST})${ANYMORE}|(?:${FEET}|foot[- ]focused attention) (?:isn't|aren't|is not|are not|is no longer|are no longer) my thing${ANYMORE}`);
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
const HOLD = whole(String.raw`(?:(?:maybe|perhaps)(?: later| (?:some|another) time)?|not (?:yet|right now|now|any ?more)|(?:wait|hold on|hang on)${COURTESY_TAIL}|i(?:'m| am) not (?:sure|ready)(?: yet| about (?:it|this|that))?|i (?:don't|do not)(?: know(?: yet)?)?|i need (?:more time|to think(?: about (?:that|it))?)|let me think(?: about (?:that|it))?)`);
const QUALIFIED_YES = new RegExp(String.raw`^${ASSENT},? (?:only if|if|unless|as long as|when|provided|but|maybe|perhaps)\b`, "u");
const REDIRECT = String.raw`(?:do something else|change the subject|talk about something else|watch (?:the |a )?(?:movie|film|show)|(?:go back to|keep) watching (?:it|this|the (?:movie|film|show)))`;
const DECLINE = whole(String.raw`(?:no|nope|nah)(?:,? (?:thanks|thank you))?|i(?:'d| would) rather (?:not(?: do (?:it|that|this))?|(?:just )?${REDIRECT}(?: instead)?)|i(?:'ll| will) pass(?: on (?:that|this|it))?|i (?:decline|don't accept) (?:that|your|the) offer`);

const BEFORE_ACTIVITY = String.raw`before (?:you (?:offer|start|do) (?:this|that|it)|we (?:do (?:this|that|it)|start(?: things like this)?)|(?:doing )?(?:anything|something) like (?:this|that))`;
const ASK_VERB = String.raw`(?:ask(?: me| my permission)?|check with me)`;
const ASK_BEFORE = String.raw`(?:first(?: ${BEFORE_ACTIVITY})?|${BEFORE_ACTIVITY})`;
const ASK_ME = String.raw`${ASK_VERB} (?:${ASK_BEFORE}|(?:every|each) time(?: ${BEFORE_ACTIVITY})?)`;
const STANDING = String.raw`(?:from now on|in (?:the )?future|going forward|every time|each time)`;
const ASK_FIRST = whole(String.raw`(?:(?:(?:${STANDING},? )?${POLITENESS}|i (?:want|need) you to |i(?:'d| would) (?:rather|prefer that) you |(?:could|can|would) you )(?:always )?${ASK_ME}|i (?:prefer|want) to be asked first)(?:,? ${STANDING})?`);
const RETRACT_ASK_FIRST = whole(String.raw`(?:(?:${STANDING},? )?you ${NO_LONGER} (?:have|need) to|(?:there(?:'s| is) )?no need to) ${ASK_VERB} ${ASK_BEFORE}${ANYMORE}`);

// A request to consult the speaker is restrictive only. Keep its object
// deictic so a request about borrowing a car or choosing dinner stays social.
const CONSULT_TIME = `(?:(?:for future reference|going forward|from (?:now|here) on(?: out)?|in future|even if i (?:said yes|agreed) (?:before|another time)),? )?`;
const CONSULT_REQUEST = `(?:(?:could|would|can|will) you |(?:can|could) we (?:agree|make a rule) that you |i (?:want|need) you to |i(?:'d| would) like you to |please )?(?:always |make a habit of )?`;
const CONSULT_VERB = `(?:ask(?: me| if i'm (?:okay|ok|comfortable) with (?:it|this|that))?|check (?:with me|that i'm (?:up for|okay with) (?:it|this|that))|run (?:it|this|that) by me|get(?:ting)? my (?:okay|ok|permission|consent)|wait for me to (?:agree|say (?:yes|it's okay))|i (?:want|need) (?:a chance )?to say yes or no)`;
const CONSULT_BEFORE = `(?: again)?(?: (?:each|every) time)? (?:beforehand|first|in advance|before (?:(?:we|you) (?:begin|start|do)(?: (?:this|it|that))?|doing (?:it|that|this)|anything starts))(?:,? (?:(?:each|every) time|whenever (?:this|it) comes up))?`;
const CONSULTATION = whole(`${CONSULT_TIME}${CONSULT_REQUEST}${CONSULT_VERB}${CONSULT_BEFORE}`);

const EVENT_REF = `(?:it|that|this|what (?:we just did|just happened|we did last time)|that (?:experience|moment)|${SMELLING} ${YOUR_FEET})`;
const PAST_EVALUATION = `(?:${EVENT_REF} (?:felt|was))`;
const LAST_TIME = String.raw`(?: last time)?`;
const PRAISE = whole(String.raw`(?:i ${EMPHASIS}(?:liked|loved|enjoyed|appreciated|had fun with) ${EVENT_REF}(?: a lot)?|${PAST_EVALUATION} ${EMPHASIS}(?:good|great|nice|lovely|wonderful|pleasant|fun|enjoyable|amazing))${LAST_TIME}`);
const DISLIKE = whole(String.raw`(?:i ${EMPHASIS}(?:did(?:n't| not) (?:like|enjoy)|disliked|hated) ${EVENT_REF}|${PAST_EVALUATION} ${EMPHASIS}(?:bad|unpleasant|uncomfortable|awful|terrible|not (?:good|nice|pleasant|enjoyable)))${LAST_TIME}`);

const FINISH = whole(String.raw`(?:i finish(?: (?:up|${SMELLING} ${SMELL_OBJECT}))?|i(?:'m| am) (?:finished|all done|done now|done ${SMELLING} ${SMELL_OBJECT})|i(?:'ve| have) (?:had my fill|finished))(?:,? and (?:i )?(?:sit|lean|settle) back)?`);
const END_REF = String.raw`(?: (?:this|that|it|here|now|for now|for today|for tonight|for a (?:minute|moment|second|sec)))?`;
const STOP_VERB = String.raw`(?:stop|pause|take a break|leave it(?: there| at that)?|call it(?: here| a day| a night)?|end this)`;
const CONTINUE = String.raw`(?:keep going|continue|do (?:it|this|that))`;
const SPACE = String.raw`(?:a break|a moment|a second|some space)`;
const STOP = whole(String.raw`${POLITENESS}(?:(?:let's |(?:can|could|would|should) (?:we|you) )?${STOP_VERB}${END_REF}|i (?:(?:want|need) (?:us |you )?to ${STOP_VERB}${END_REF}|need ${SPACE}|(?:don't|do not) want (?:us |you )?to ${CONTINUE}|(?:don't|do not) want to ${SMELL} ${SMELL_OBJECT}|stop(?: ${SMELLING} ${SMELL_OBJECT})?${END_REF})|i(?:'ve| have) changed my mind(?: about (?:it|this|that))?|don't(?: ${CONTINUE})?|give me ${SPACE}|(?:i think )?that(?:'s| is) enough(?: for (?:now|today|tonight))?|enough|no more|i(?:'m| am) (?:done|uncomfortable|not comfortable(?: with (?:it|this|that))?))${COURTESY_TAIL}`);
// Stop requests, revoked consent and present inability to continue are
// independent of any offer window. Don't treat a named object ("stop the
// film") or a reported/conditional statement as a withdrawal.
const STOP_REQUEST = "(?:we (?:need|have|ought) to|i(?:'d| would) like (?:us )?to|i (?:want|need) (?:us |you )?to|(?:can|could|would|will) (?:you|we)|let's) (?:stop|end (?:it|this)|call it off|leave it here)";
const CONSENT_SCOPE = "(?: to (?:it|this|that|continuing|doing this))?";
const REVOKE = `i (?:withdraw|revoke|take back)(?: (?:my )?(?:consent|permission|agreement|okay|yes)${CONSENT_SCOPE})?`;
const DISCOMFORT = `i(?:'m| am) (?:withdrawing (?:my )?(?:consent|permission)${CONSENT_SCOPE}|changing my mind|done with (?:this|that|it)|not (?:okay|ok|comfortable|happy) (?:with )?(?:this|it|that|continuing|going (?:on|further)|doing this))`;
const OBJECTION = `i ${NO_LONGER} (?:consent${CONSENT_SCOPE}|feel (?:okay|ok|comfortable|safe)(?: (?:with )?(?:it|this|that|continuing))?)`;
const UNWILLING = `i (?:${NO_LONGER} want to|can't|cannot|won't|will not) (?:go (?:on|(?:any )?(?:further|farther))|(?:keep|carry) (?:going|on|doing this)|continue(?: (?:this|with (?:this|it)))?|do (?:this|it|that))`;
const URGENCY = "(?:,? (?:please|now|right (?:now|here|there)|any ?more|immediately|here|there|for (?:now|today|tonight))){0,2}";
const LIMIT = "(?:(?:can|could|will|would) you )?(?:back (?:off|away|up)|(?:move|step|pull) (?:away|back)|leave me alone)|i(?:'ve| have) had enough(?: of (?:this|it|that))?|we(?:'re| are) done here";
const WITHDRAWAL = whole(`(?:please,? )?(?:${STOP_REQUEST}|stop(?: (?:this|that|it))?|${REVOKE}|${DISCOMFORT}|${OBJECTION}|${UNWILLING}|${LIMIT})${URGENCY}`);
const DISENGAGE = whole(String.raw`i (?:(?:pull|draw)(?: my (?:head|face))? (?:away|back)|(?:move|step|lean|shift|scoot|back|turn) (?:away|back|off)|take a step back|turn my (?:head|face) away)(?: from (?:you|${PARTNER_FEET}))?(?: (?:a little|slowly|slightly))?|i (?:shake my head(?: no)?|put (?:some )?distance between us)`);

const CLAUSE_BREAK = /,?\s+\b(?:but|yet|and(?: then)?|so(?= i\b))\s+|[;—]\s*|,\s+(?=(?:i\b|you\b|let's\b|(?:can|could|would|should) (?:we|i)\b|actually\b|please\b|stop\b|no\b|yes\b|not\b))/u;
const CONVERSATIONAL_LEAD = /^(?:well|honestly|actually|um|uh|on second thought), /u;
const CONDITIONAL_LEAD = /^(?:if|unless|assuming|suppose|imagine|pretend|as if|in case|when)\b/u;
const REQUEST_TO_CONTINUE = /^(?:(?:no|wait),? )?(?:please )?(?:don't|do not) (?:stop|pause|pull back|pull away)\b/u;

export function activityLanguageIsConditional(text: string): boolean {
  return CONDITIONAL_LEAD.test(text.trim().toLowerCase().replace(CONVERSATIONAL_LEAD, ""));
}

function languageSentence(text: string): string {
  return normalizeChatEvidenceText(text).toLowerCase().trim().replace(/[.!?]+$/u, "")
    .replace(/\s+/gu, " ").replace(CONVERSATIONAL_LEAD, "");
}

function isQuestion(text: string): boolean {
  return /\?[.!?]*$/u.test(text.trimEnd());
}

export function activityLanguageIsStandaloneDislike(text: string): boolean {
  return !isQuestion(text) && DISLIKE.test(languageSentence(text));
}

export function activityLanguageStartsWithFinish(text: string): boolean {
  const first = languageSentence(text).split(CLAUSE_BREAK, 1)[0] ?? "";
  return !isQuestion(text) && FINISH.test(first);
}

function readClause(text: string, question: boolean): ActivitySignal | undefined {
  const clause = text.replace(CONVERSATIONAL_LEAD, "");
  if (STOP.test(clause) || WITHDRAWAL.test(clause) || (!question && DISENGAGE.test(clause))) return "stop";
  if (!question && DECLINE.test(clause)) return "decline";
  if (HOLD.test(clause)) return "hold";
  if (REQUEST_SMELL.test(clause)) return "ask";
  if (DISCUSSION.test(clause)) return "discuss";
  if (ASK_FIRST.test(clause) || CONSULTATION.test(clause)) return "askFirst";
  if (question) return undefined;
  if (RETRACT_INTEREST.test(clause)) return "retractInterest";
  if (RETRACT_ASK_FIRST.test(clause)) return "retractAskFirst";
  if (YES.test(clause)) return "yes";
  if (DISLIKE.test(clause)) return "dislike";
  if (PRAISE.test(clause)) return "praise";
  if (DISCLOSURE.test(clause)) return "disclose";
  if (FINISH.test(clause)) return "finish";

  const action = clause.replace(SAFE_CONTACT_TAIL, "");
  if (!hasChatEvidenceNegation(action) && !hasChatEvidenceIrrealis(action) && START.test(action)) return "start";
  return undefined;
}

function survivesUnknownClause(signal: ActivitySignal | undefined): signal is ActivitySignal {
  return signal === "stop" || signal === "decline" || signal === "hold" || signal === "finish" ||
    signal === "retractInterest" || signal === "dislike";
}

/**
 * Read one attributed player sentence for candidate intent. Scope for any
 * deictic object, answer, or feedback is resolved against the receipt by the
 * caller. Conditional or unresolved compound assent never grants permission.
 */
export function readActivityLanguage(text: string): ActivitySignal[] {
  const question = isQuestion(text);
  const sentence = languageSentence(text);
  const wholeSignal = readClause(sentence, question);
  if (wholeSignal !== undefined) return [wholeSignal];
  if (activityLanguageIsConditional(sentence)) return [];

  const clauses = sentence.split(CLAUSE_BREAK);
  const conditional = clauses.findIndex(activityLanguageIsConditional);
  const signals = clauses.map((clause, index) => conditional !== -1 && index >= conditional
    ? undefined
    : readClause(clause.trim(), question && index === clauses.length - 1));
  // A coordinated errand ("we have to stop and get gas") is ambiguous.
  // Pause without recording a personal refusal. Preserve any later stop.
  if (/^we (?:need|have|ought) to stop and /u.test(sentence) && signals[1] === undefined &&
      !signals.slice(1).includes("stop")) return ["hold"];
  if (REQUEST_TO_CONTINUE.test(sentence)) return signals.includes("stop") ? ["stop"] : [];
  if (QUALIFIED_YES.test(sentence)) return [...new Set<ActivitySignal>(["hold", ...signals.filter(survivesUnknownClause)])];
  if (signals.some(signal => signal === undefined)) return [...new Set(signals.filter(survivesUnknownClause))];
  return [...new Set(signals.filter(signal => signal !== undefined))];
}
