import type { ChatActivityReceipt } from "@/contracts/turns/chat-intimate";
import { readActivityScene } from "@/contracts/turns/chat-activity-scene";
import { normalizeChatEvidenceText } from "@/lib/chat-input-evidence";
import { parseMessageSpansWithOffsets } from "@/lib/message-spans";
import { parseSegments } from "@/lib/segmenter";

function speechOutcome(receipt: ChatActivityReceipt) {
  if (receipt.result === "offer") return receipt.focus === "sniff" ? "offer" : "unsupported";
  if (receipt.result !== "accept") return undefined;
  if (receipt.line === "yes") return "acknowledge";
  return receipt.focus === "footjob" ? "discussion" : "permission";
}

const activitySpeech = {
  offer: "In your own voice, put one clear invitation in quoted character dialogue on its own line. Ask whether the player would like to come close and smell your bare feet without touching. Ask only that question and wait for the answer.",
  permission: "In your own voice, put one clear permission in quoted character dialogue on its own line. Explicitly let the player come close and smell your bare feet without touching. Wait for the player to start in a separate turn.",
  discussion: "In your own voice, explicitly agree only to talk about a footjob in quoted character dialogue on its own line. Leave movement and permission to perform it out of this reply.",
  acknowledge: "Acknowledge the player's answer in character and leave the next move to them. Keep the offer's scope and wait for a separate start.",
};

export function activitySpeechInstruction(receipt: ChatActivityReceipt): string | undefined {
  const outcome = speechOutcome(receipt);
  return outcome && outcome !== "unsupported" ? activitySpeech[outcome] : undefined;
}

// Match a complete, presently offered action, including actor, recipient and scope.
const SMELL = String.raw`(?:smell|sniff|(?:take|have) (?:a|one) (?:quick )?(?:sniff|smell) of)`;
const CLOSE = String.raw`(?:come|get|lean|move|sit|scoot) (?:(?:a (?:little|bit)|in|up) )?(?:close|closer|nearer|near)`;
const DISTANCE = String.raw`(?:up close|from close (?:by|range)|at close range|close up)`;
const NO_TOUCH = String.raw`(?:(?:just )?without (?:(?:any )?(?:physical )?contact|touch(?:ing)?(?: (?:them|me|my feet))?|mak(?:e|ing) (?:any )?(?:physical )?contact)|no (?:physical )?(?:contact|touching)|hands off)`;
const SCOPE = String.raw`(?:${CLOSE} (?:and |to )?|${DISTANCE},? )?${SMELL} my bare feet(?: ${DISTANCE})?(?: *, *| *[-–—;] *| +)(?:but |and )?${NO_TOUCH}`;
const COURTESY = String.raw`(?:(?:well|okay|ok|alright|all right|sure|yes|yeah|of course),? )?`;
const OFFER = new RegExp(String.raw`^(?:(?:would|do) you (?:like|want) to |want to |how would you like to )${SCOPE}\s*\?$`, "u");
const PERMISSION = new RegExp(String.raw`^${COURTESY}(?:you (?:can|may|have my permission to|are welcome to) |you're welcome to |go ahead(?: and|,)? |feel free to |i(?:'ll| will) let you )${SCOPE}[.!]?$`, "u");
const DISCUSSION = new RegExp(String.raw`^${COURTESY}(?:(?:we (?:can|may)|let's) (?:just )?(?:talk|chat) about|we (?:can|may) (?:just )?discuss|i(?:'m| am) (?:open to|happy to|fine with|okay with|willing to) (?:talk(?:ing)? about|discuss(?:ing)?)) (?:a|the|giving you a) foot ?job(?: (?:only|for now))?[.!]?$`, "u");
const TOPIC = /\b(?:feet|foot|toes?|foot ?job)\b/u;

const REFUSAL = /(?:^|[.!?;]\s+)(?:no(?:pe)?|nah|actually,? no|not (?:now|yet|today|tonight)|never\s*mind|please wait|wait|stop)(?:[,.!;]|$)|\b(?:no (?:thanks|way)|change[ds]? (?:my|her|his|their) mind|(?:not|no longer) (?:okay|ok|fine|comfortable|ready|interested|willing)|(?:you (?:can|may|should)|i (?:do|can|will|would))\s+not|(?:you|i) (?:can't|cannot|won't|mustn't|wouldn't)(?: let)?|(?:i |we )?(?:don't|do not) (?:want|start|do (?:it|that|this))|(?:let's|please) (?:stop|wait|not)|(?:shakes?|shook) (?:my|your|her|his|their) head|take(?:s|n)? (?:it|the offer|the permission) back|withdraw(?:s|n|ing)? (?:the|my|her|his|their) (?:offer|permission))\b/u;
const QUALIFIED = /\b(?:if|unless|until|provided|assuming|as long as|maybe|perhaps|tomorrow|yesterday|earlier|used to|next time|last time|later|not yet|only when|after (?:you|we|i))\b/u;
const INTERRUPTION = new Set(["public", "apart", "back", "busy", "rub"]);
const SCENE_CONFLICTS = [
  /\b(?:out of (?:your|my|each other's) reach|(?:their|her|his|my|the) feet (?:are|were|stay|remain) (?:covered|socked|shod|not bare))\b/u,
  /\b(?:puts?|pulls?|slips?|slides?|dons?|putting|pulling|slipping|slipped|slid) (?:\w+ ){0,3}(?:socks|shoes|boots|slippers) (?:back )?on\b/u,
  /\b(?:pulls?|draws?|tucks?|hides?|tucked|hide|hid|drew|pulled) (?:\w+ ){0,2}(?:feet|foot|toes) (?:away|under|inside|back)\b/u,
  /\b(?:gets?|stands?|rises?|stood|rose) up (?:from|off) (?:the|her|his|their) (?:sofa|couch|seat)\b/u,
  /\b(?:everyone|people|the others) (?:can see|are watching)\b/u,
  /\b(?:walks?|steps?|comes?|walked|stepped|came) (?:into|back into) (?:the|our) (?:room|living room|apartment)\b/u,
  /\b(?:someone|somebody|a guest|a friend|(?:my|your|the) roommate) (?:comes?|walks?|steps?|enters?|appears?|is) (?:here|in|inside|back|at the door|around)\b/u,
  /\b(?:the|our) (?:movie|show|film|game) (?:starts?|resumes?|comes back on|is still playing)\b/u,
];

// Search outside the recognized permission clause for physical onset or a change in scope.
const PHYSICAL_CONFLICTS = [
  /\b(?:touch|kiss|rub|lick|stroke|grab|massage)(?:es|s|ed|ing)? (?:them|me|those)\b/u,
  /\b(?:you|i) (?:already |now |finally |just )?(?:can |could |start(?:ed)? to |beg(?:in|an) to )?(?:smell|sniff|inhale)(?:s|ed|ing)?\b/u,
  /\b(?:you|i) (?:lean(?:ed)?|bend|bent|lower(?:ed)?|move(?:d)?) (?:\w+ ){0,5}(?:to (?:smell|sniff|inhale)|over (?:her|his|their|my) feet)\b/u,
  /\b(?:your|my|the) (?:nose|face) (?:is|was|hovers?|hovered|brush(?:es|ed)?|touch(?:es|ed)?|press(?:es|ed)?) (?:\w+ ){0,5}(?:feet|foot|toes)\b/u,
  /\b(?:lick|kiss|rub|massage|grab|stroke|caress|touch|press|brush)(?:es|s|ed|ing)? (?:\w+ ){0,3}(?:feet|foot|toes|skin|ankle)\b/u,
  /\b(?:do|giv(?:e|es|ing)|gave|perform(?:s|ing)?|starts?|began|begins?) (?:you |me |him |her |them )?(?:a|the|that) foot ?job\b/u,
];
const WRONG_ATTRIBUTION = /[,：:]$/u;
const UNSPOKEN = /\b(?:recalls?|remembers?|quotes?|practi[cs]es?|imagines?|pretends?|dreams?|silently mouths?|says? nothing|never says?)\b[^.!?]*[.!?]?$/u;
const TOUCH_LIMIT = new RegExp(String.raw`\b${NO_TOUCH}\b`, "gu");

function clean(text: string): string {
  return normalizeChatEvidenceText(text).toLowerCase().replace(/\s+/gu, " ").trim();
}

function contradictsActivity(text: string): boolean {
  const prose = clean(text).replace(TOUCH_LIMIT, "");
  if (REFUSAL.test(prose) || SCENE_CONFLICTS.some(pattern => pattern.test(prose))
    || PHYSICAL_CONFLICTS.some(pattern => pattern.test(prose))) return true;
  return text.split(/(?<=[.!?])\s+|\n+/u).some(sentence => {
    const scene = clean(sentence).replace(/^(?:you|she|he|they)\s+/u, "i ");
    return readActivityScene(scene).some(signal => INTERRUPTION.has(signal));
  });
}

const QUOTE_PAIRS: Readonly<Record<string, string>> = { '"': '"', "“": "”" };

/** A narrated promise or ambiguous quote cannot confirm a receipt. */
export function visibleActivityReply(receipt: ChatActivityReceipt, reply: string, npcName = ""): boolean {
  const outcome = speechOutcome(receipt);
  if (!outcome) return true;
  if (outcome === "unsupported" || !reply.trim()) return false;

  const questionCount = [...reply.matchAll(/\?/gu)].length;
  if (questionCount !== (outcome === "offer" ? 1 : 0)) return false;

  // Follow the renderer's solo attribution, including its treatment of known
  // speaker tags. Then require an actual quoted clause, not an entire tagged beat.
  const segments = parseSegments(reply, [npcName], { attributeStandaloneQuotes: true });
  const expected = outcome === "offer" ? OFFER : receipt.focus === "sniff" ? PERMISSION : DISCUSSION;
  let grants = 0;
  let acknowledged = false;
  let priorNarration = "";
  for (const segment of segments) {
    let end = 0;
    const spans = parseMessageSpansWithOffsets(segment.content.replace(/[“”]/gu, '"'));
    for (const span of spans) {
      if (span.kind !== "speech") {
        if (span.kind === "narration") {
          if (contradictsActivity(span.text)) return false;
          priorNarration = span.text;
          if (/\b(?:she|he|they) (?:nods?|smiles? and waits?)\b/u.test(clean(span.text))) acknowledged = true;
        } else if (TOPIC.test(clean(span.text))) {
          return false;
        }
        end = span.end;
        continue;
      }

      // The offsets bound the trimmed body. Find its original delimiters to
      // keep mixed double-quote pairs and same-line attribution out of evidence.
      const leading = segment.content.slice(end, span.start).trimEnd();
      const trailing = segment.content.slice(span.end).trimStart();
      const open = leading.at(-1) ?? "";
      const close = trailing[0];
      const beforeLine = leading.slice(0, -1).split("\n").at(-1)?.trim();
      const afterLine = trailing.slice(1).split("\n")[0]?.trim();
      end = span.end;
      const owner = segment.speaker === npcName && QUOTE_PAIRS[open] === close
        && !beforeLine && !afterLine
        && !WRONG_ATTRIBUTION.test(priorNarration) && !UNSPOKEN.test(clean(priorNarration));
      for (const sentence of span.text.split(/(?<=[.!?])\s+/u)) {
        const speech = clean(sentence);
        if (owner && /^(?:okay|ok|all right|alright|good|sure|yes|of course|take your time|i understand)\b/u.test(speech)) acknowledged = true;
        if (owner && expected.test(speech)) {
          grants++;
          continue;
        }
        if (contradictsActivity(sentence) || TOPIC.test(speech) || QUALIFIED.test(speech)) return false;
      }
      priorNarration = "";
    }
  }
  return grants === 1 || (outcome === "acknowledge" && acknowledged && grants === 0);
}
