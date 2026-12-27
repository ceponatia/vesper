import {
  hasChatEvidenceIrrealis,
  hasChatEvidenceNegation,
  normalizeChatEvidenceText,
} from "@/lib/chat-input-evidence";
import type { ActivitySignal } from "./chat-activity-signal";

const NOW = String.raw`(?: (?:now|here|tonight|for now|again|at last|finally))?`;
const SURFACE = String.raw`(?:sofa|couch|loveseat|bed|bench|futon|floor|rug|mat)`;
const SEATING = String.raw`(?:on(?:to)?|into) (?:the|this|our|your|my|a) (?:(?:living[- ]room|comfy|soft) )?${SURFACE}`;
const BESIDE = String.raw`(?:right )?(?:beside|next to|alongside|close beside) (?:you|her|him|them|each other)`;
const SEAT = String.raw`(?:sit(?:ting)?(?: down)?|sat(?: down)?|settl(?:e|ed|ing)(?: down| in)?|sank|sink(?:ing)?|curl(?:ed|ing)? up|stretch(?:ed|ing)? out|flop(?:ped|ping)?(?: down)?|plop(?:ped|ping)?(?: down)?|drop(?:ped|ping)? down|eas(?:e|ed|ing) down|tak(?:e|es|ing) a seat|get(?:ting)? comfortable|got comfortable|took a seat|mak(?:e|ing) (?:myself|ourselves) comfortable|made (?:myself|ourselves) comfortable|seated)`;
const MOVE_CLOSE = String.raw`(?:mov(?:e|ed|ing)|scoot(?:ed|ing)?|slid(?:e|ing)?|step(?:ped|ping)?|shift(?:ed|ing)?|(?:am|are|was|were))`;
const PARTICIPANT = String.raw`(?:i|we|you and i|the two of us)`;
const BE = String.raw`(?:am|are|was|were)`;
const PROGRESSIVE = String.raw`(?:${BE} )?`;
const ACTIVITY = String.raw`(?:movie|film|show|episode|game|match|video|music|(?:tv|television))`;
const THE_ACTIVITY = String.raw`(?:the|our|this|that|a|another) ${ACTIVITY}`;
const WORK = String.raw`(?:work|dinner|my book|my phone|my homework|the book|the screen)`;
const LOCATION = String.raw`(?:the (?:room|house|apartment|living room|place)|here)`;
const PERSON = String.raw`(?:some(?:one|body)|(?:a|my|your|our|the) (?:roommate|friend|neighbor|neighbour|guest)|(?:other )?people)`;

function assertion(pattern: string): RegExp {
  return new RegExp(String.raw`^${pattern.replace(/\n */gu, "")}${NOW}$`, "u");
}

const PRIVATE = assertion(String.raw`(?:
  (?:we|you and i|the two of us) (?:
    (?:are|were) (?:finally |still )?(?:all alone|alone|alone together|here alone|alone here|by ourselves|on our own|the only (?:ones|people) here)
    |(?:have got|have|had|got) (?:the (?:place|room|house|apartment|living room)|it|this room) (?:all )?to ourselves
    |(?:finally )?have (?:some |a little )?privacy
  )
  |(?:it is|it was) (?:finally |still )?just (?:us|the two of us|you and me|me and you)(?: here)?
  |(?:there is|there was) (?:nobody|no one) else (?:here|in the room|around)
  |(?:nobody|no one) else (?:is|was) (?:here|in the room|around)
  |(?:the (?:place|room|house|apartment|living room)) (?:is|was) (?:ours alone|all ours)
)`);

const PRIVACY_LOST = assertion(String.raw`(?:
  (?:we|you and i|the two of us) (?:
    (?:are|were) (?:no longer|not) (?:alone|by ourselves|on our own)(?: anymore)?
    |(?:aren't|weren't) (?:alone|by ourselves|on our own)(?: anymore)?
    |(?:are|were) (?:back |out )?in public
    |(?:lost|lose) (?:our|some) privacy
  )
  |(?:(?:it is|it was) (?:not|no longer)|it isn't|it wasn't) just (?:us|the two of us|you and me|me and you)(?: anymore)?
  |${PERSON} (?:
    (?:is|are|was|were) (?:here|back|in the room|around)
    |(?:enter|enters|entered) ${LOCATION}
    |(?:walk|walks|walked|come|comes|came|step|steps|stepped) (?:in|into ${LOCATION})(?: to join us)?
    |(?:join|joins|joined) us
  )
)`);

const SEATING_POSITION = String.raw`(?:${PROGRESSIVE}${SEAT}(?: ${BESIDE})? ${SEATING}(?: ${BESIDE})?|${BE} ${SEATING}(?: ${BESIDE})?)`;
const SUPPORT = assertion(String.raw`${SEATING_POSITION}(?: together)?`);
const SEATING_CLOSE = assertion(String.raw`(?:${PROGRESSIVE}${SEAT} ${BESIDE} ${SEATING}|${PROGRESSIVE}${SEAT} ${SEATING} ${BESIDE}|${BE} ${SEATING} ${BESIDE})`);
const TOGETHER = assertion(String.raw`${SEATING_POSITION} together`);
const CLOSE = assertion(String.raw`(?:${PROGRESSIVE}(?:${SEAT}|${MOVE_CLOSE}) ${BESIDE}|(?:${BE}|(?:get|got|move|moved)) (?:right )?close to (?:you|her|him|them|each other)|(?:sit|sat|(?:are|were) sitting) side by side)`);

const AWAY = assertion(String.raw`${PROGRESSIVE}(?:
  (?:leav(?:e|ing)|left|exit(?:ed|ing)?) ${LOCATION}
  |(?:head(?:ed|ing)?|go(?:ing)?|went|walk(?:ed|ing)?|step(?:ped|ping)?) (?:out(?: of ${LOCATION})?|away(?: from (?:you|her|him|them))?|(?:into|to) (?:the (?:hall|hallway|kitchen|bedroom|bathroom)|another room))
  |(?:leav(?:e|ing)|left) (?:you|her|him|them) (?:here|alone)
  |(?:am|are|was|were) (?:in (?:another|separate) rooms?|apart)
)`);

const DRAW_BACK = assertion(String.raw`${PROGRESSIVE}(?:
  (?:get(?:ting)?|got|stand(?:ing)?|stood|ris(?:e|ing)|rose) up(?: from (?:the|our|your|my) (?:${SURFACE}|seat))?
  |(?:stand(?:ing)?|stood|ris(?:e|ing)|rose) from (?:the|our|your|my) (?:${SURFACE}|seat)
  |(?:draw(?:ing)?|drew|pull(?:ed|ing)?|lean(?:ed|ing)?|sit(?:ting)?|sat|step(?:ped|ping)?) back(?: (?:from|away from) (?:you|her|him|them|each other))?
  |(?:scoot(?:ed|ing)?|mov(?:e|ed|ing)|shift(?:ed|ing)?) (?:back|away)(?: from (?:you|her|him|them|each other))?
)`);

const BREAK = String.raw`(?:a|another) (?:(?:quiet|quick|short|little|brief|private|well-earned) )?(?:break|breather|pause)`;
const PLAYER_PAUSE = assertion(String.raw`${PROGRESSIVE}(?:
  (?:paus(?:e|ed|ing)|stop(?:ped|ping)?|finish(?:ed|ing)?) ${THE_ACTIVITY}
  |(?:stop(?:ped|ping)?|finish(?:ed|ing)?) (?:watching|playing) ${THE_ACTIVITY}
  |(?:put(?:ting)?|switch(?:ed|ing)?|turn(?:ed|ing)?) ${THE_ACTIVITY} (?:on pause|off)
  |(?:switch(?:ed|ing)?|turn(?:ed|ing)?) off ${THE_ACTIVITY}
  |(?:hit|hitting|press(?:ed|ing)?|tap(?:ped|ping)?) pause(?: on ${THE_ACTIVITY})?
  |(?:tak(?:e|ing)|took|hav(?:e|ing)|had) ${BREAK}(?: from ${THE_ACTIVITY})?
  |(?:paus(?:e|ed|ing)|stop(?:ped|ping)?) for ${BREAK}
)`);
const SCENE_PAUSE = assertion(String.raw`(?:
  (?:the )?(?:(?:end|closing|final) )?credits (?:roll|rolled|start (?:rolling|to roll)|are rolling|have started rolling)
  |(?:the|our|this) ${ACTIVITY} (?:ends?|ended|finishes|finished|(?:is|was) (?:over|finished|paused|on pause)|comes to an end|came to an end)
  |(?:it's|it is|it was) (?:intermission|half[- ]time)
)`);

const PLAYER_BUSY = assertion(String.raw`${PROGRESSIVE}(?:
  (?:watch(?:ed|ing)?|play(?:ed|ing)?|resum(?:e|ed|ing)|restart(?:ed|ing)?|start(?:ed|ing)?|put(?:ting)? on|focus(?:ed|ing)? on) ${THE_ACTIVITY}
  |(?:start(?:ed|ing)?|keep|kept|continu(?:e|ed|ing)) (?:watching|playing) ${THE_ACTIVITY}
  |(?:turn(?:ed|ing)?|switch(?:ed|ing)?) (?:on ${THE_ACTIVITY}|${THE_ACTIVITY} on)
  |(?:hit|hitting|press(?:ed|ing)?) play(?: on ${THE_ACTIVITY})?
  |(?:get(?:ting)?|got|go(?:ing)?|went|return(?:ed|ing)?) (?:back )?to (?:${THE_ACTIVITY}|${WORK})
  |(?:read(?:ing)?|focus(?:ed|ing)? on) ${WORK}
  |(?:turn(?:ed|ing)?|shift(?:ed|ing)?|return(?:ed|ing)?) (?:my|our) (?:attention|eyes|gaze) (?:back )?to (?:${THE_ACTIVITY}|${WORK})
  |(?:start(?:ed|ing)?|keep|kept|continu(?:e|ed|ing)) (?:cooking(?: dinner)?|playing|watching|working|reading)
  |(?:start(?:ed|ing)?|play(?:ed|ing)?) another round
)`);
const SCENE_BUSY = assertion(String.raw`(?:the|our|this) ${ACTIVITY} (?:is (?:still )?(?:on|playing|underway|going|back on)|(?:starts?|started)(?: playing)?|resumes?|resumed|(?:comes|came) back on|(?:starts?|started) back up)`);

const RUB_ADVERB = String.raw`(?:absent-?mindedly|casually|gently|slowly|lightly|idly)`;
const RUB = assertion(String.raw`${PROGRESSIVE}(?:${RUB_ADVERB} )?(?:
  (?:(?:start(?:ed|ing)?|began|begin(?:ning)?) (?:to )?|tr(?:y|ied|ying) to )?(?:rub(?:bed|bing)?|massag(?:e|ed|ing)) (?:your|her|his|their) (?:bare )?(?:feet|foot|toes)
  |(?:giv(?:e|ing)|gave) (?:you|her|him|them) a foot rub
)(?: ${RUB_ADVERB})?`);
const ATTEMPT_TO_RUB = /\btr(?:y|ied|ying) to /u;

const PARTICIPANT_CLAUSE = new RegExp(String.raw`^(?<actor>${PARTICIPANT}) (?<predicate>.+)$`, "u");
const SCENE_SUBJECT = new RegExp(String.raw`^(?<actor>${PARTICIPANT}|${PERSON}) (?<predicate>.+)$`, "u");
const JOIN = /(,? +(?:and then|and|but|then|while|though) +|[,;] *)/u;
const CONTINUATION = /\b(?:and|then|but)\b/u;
const DIRECT_LEAD_IN = /^(?:[\p{L}]+|(?:opens?|opened|pushes?|pushed) (?:open )?the door(?: open)?)$/u;
const SCENE_INTERRUPTION = new Set<ActivitySignal>(["public", "apart", "back", "busy", "rub"]);
const BREAK_SUFFIX = new RegExp(String.raw` for ${BREAK}${NOW}$`, "u");
const CONDITIONAL = /\b(?:if|unless|until|assuming|provided that)\b/u;
const OTHER_TIME = /\b(?:yesterday|tomorrow|last (?:night|week|month|year|time)|next (?:week|month|year|time)|used to|back then|earlier|before that|hours? ago|minutes? ago|will|'ll|in the past)\b/u;
const CONTRACTIONS: Readonly<Record<string, string>> = {
  "i'm": "i am",
  "we're": "we are",
  "we've": "we have",
  "it's": "it is",
  "there's": "there is",
};

function sceneClause(clause: string): ActivitySignal[] {
  if (PRIVACY_LOST.test(clause)) return ["public"];
  if (hasChatEvidenceNegation(clause)) return [];

  // Trying to touch feet is an observed attempt, even when contact is uncertain.
  const participant = PARTICIPANT_CLAUSE.exec(clause)?.groups;
  const predicate = participant?.predicate ?? "";
  const position = predicate.replace(BREAK_SUFFIX, "");
  if (RUB.test(predicate) && !hasChatEvidenceIrrealis(clause.replace(ATTEMPT_TO_RUB, ""))) {
    return ["rub"];
  }
  if (hasChatEvidenceIrrealis(clause)) return [];
  if (PRIVATE.test(clause)) return ["private"];
  if (SCENE_PAUSE.test(clause)) return ["pause"];
  if (SCENE_BUSY.test(clause)) return ["busy"];
  if (!participant) return [];

  const signals: ActivitySignal[] = [];
  if (SUPPORT.test(position)) signals.push("support");
  if (SEATING_CLOSE.test(position) || CLOSE.test(position) || (participant.actor !== "i" && TOGETHER.test(position))) {
    signals.push("close");
  }
  if (signals.length > 0 && position !== predicate) signals.push("pause");
  if (AWAY.test(predicate)) signals.push("apart");
  if (DRAW_BACK.test(predicate)) signals.push("back");
  if (PLAYER_BUSY.test(predicate)) signals.push("busy");
  if (PLAYER_PAUSE.test(predicate)) signals.push("pause");
  return signals;
}

/** Reads current scene facts from a single already-attributed sentence, in clause order. */
export function readActivityScene(text: string): ActivitySignal[] {
  const sentence = normalizeChatEvidenceText(text)
    .toLowerCase()
    .trim()
    .replace(/\s+/gu, " ")
    .replace(/\b(i'm|we're|we've|it's|there's)\b/gu, contraction => CONTRACTIONS[contraction] ?? contraction)
    .replace(/(?<!\.)[.!]$/u, "");
  if (/[?"“”]/u.test(sentence) || CONDITIONAL.test(sentence) || OTHER_TIME.test(sentence)) return [];

  const direct = sceneClause(sentence);
  if (direct.length > 0) return direct;

  // Try an adjacent pair before splitting a subject or object such as "you and I".
  const parts = sentence.split(JOIN);
  const signals: ActivitySignal[] = [];
  let actor: string | undefined;
  let uninterrupted = true;
  for (let index = 0; index < parts.length; index += 2) {
    let clause = parts[index] ?? "";
    let explicit = sceneClause(clause);
    if (parts[index + 1] === " and ") {
      const compound = clause + parts[index + 1] + parts[index + 2];
      const joined = sceneClause(compound);
      if (joined.length > 0) {
        clause = compound;
        explicit = joined;
        index += 2;
      }
    }
    const found = explicit.length > 0 || !actor ? explicit : sceneClause(`${actor} ${clause}`);
    if (found.length === 0) {
      if (hasChatEvidenceIrrealis(clause)) break;
      uninterrupted = false;
      // A concrete lead-in can share its subject with an interruption, as in
      // "someone opens the door and walks in". Never inherit from an open-ended predicate.
      const subject = SCENE_SUBJECT.exec(clause)?.groups;
      actor = subject && DIRECT_LEAD_IN.test(subject.predicate ?? "") && CONTINUATION.test(parts[index + 1] ?? "")
        ? subject.actor
        : undefined;
      continue;
    }
    signals.push(...(uninterrupted ? found : found.filter(signal => SCENE_INTERRUPTION.has(signal))));
    actor = SCENE_SUBJECT.exec(clause)?.groups?.actor ?? (explicit.length > 0 ? undefined : actor);
  }
  return signals;
}
