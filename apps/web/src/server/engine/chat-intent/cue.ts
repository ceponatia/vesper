/* One-turn cue detection and its sensory allowance. No persistence or model call. */

import { chatEvidenceCandidateFlags, chatEvidenceSentences } from "@/lib/chat-input-evidence";
import type { SensoryFocusHint } from "./sensory-focus";
import { indexedMatches } from "./text-matches";

export interface ChatCueHint {
  /** The player drew close / approached / reached toward the character. */
  proximity: boolean;
  /** The player made physical contact (touch / hold / embrace). */
  touch: boolean;
  /** The beat turned intimate (kiss / taste / undress / explicit). */
  intimate: boolean;
  /**
   * The player's attention is on the character's appearance — a look-over, a stare,
   * a compliment, a mention of a feature or what they're wearing.
   * Unlike the three above this is NOT proximity-gated: sight carries at any distance.
   */
  attention: boolean;
}

const PROXIMITY_RE =
  /\b(?:lean(?:s|ed|ing)?(?: in| close(?:r)?| toward)?|step(?:s|ped|ping)? (?:close|closer|toward|in)|move(?:s|d)? (?:close|closer|in|toward)|draw(?:s|n|ing)? (?:close|near)|drew (?:close|near)|come(?:s)? closer|slide(?:s|d)? (?:up |in )?(?:beside|next to|close)|press(?:es|ed)? (?:close|against)|sit(?:s|ting)? (?:beside|next to|close)|close the (?:distance|gap)|right up (?:to|against)|inches from)\b/i;

const TOUCH_RE =
  /\b(?:touch(?:es|ed|ing)?|brush(?:es|ed|ing)?(?: against)?|stroke(?:s|d|ing)?|caress(?:es|ed|ing)?|hold(?:s|ing)?|held|hug(?:s|ged|ging)?|embrace(?:s|d|ing)?|take[sn]? (?:your|her|his|their|my) hand|took (?:your|her|his|their|my) hand|grab(?:s|bed|bing)?|squeeze(?:s|d|zing)?|run(?:s|ning)? (?:a |my |your |his |her |their )?(?:hand|fingers|palm)|rest(?:s|ed)? (?:a |my |your |his |her |their )?hand|pull(?:s|ed)? (?:you|her|him|them) (?:close|in)|wrap(?:s|ped)? (?:an? )?arm)\b/i;

// Appearance-directed attention: a gaze verb aimed at a person, an appearance
// compliment, or a possessive + body/clothing noun ("your hair", "her legs"). The
// gaze verbs require a person object so "I glance at the clock" stays silent; the
// possessive arm deliberately excludes "my" (the player's own body isn't the
// character's appearance). A false positive costs only an unused one-turn invite.
const ATTENTION_RE =
  /\b(?:look(?:s|ed|ing)? (?:you|her|him|them) (?:up and down|over)|look(?:s|ed|ing)? (?:at|over) (?:you|her|him|them)\b|watch(?:es|ed|ing)? (?:you|her|him|them)\b|star(?:e|es|ed|ing) at (?:you|her|him|them)\b|gaz(?:e|es|ed|ing) at (?:you|her|him|them)\b|glanc(?:e|es|ed|ing) (?:at|over) (?:you|her|him|them)\b|check(?:s|ed|ing)? (?:you|her|him|them) out|siz(?:e|es|ed|ing) (?:you|her|him|them) up|drink(?:s|ing)? (?:you|her|him|them) in|admir(?:e|es|ed|ing) (?:you|her|him|them)\b|(?:my|his|her|their) eyes (?:linger|trace|travel|wander|drift|rake|roam)|can't (?:stop|help) (?:looking|staring)|you look (?:beautiful|gorgeous|stunning|amazing|incredible|lovely|radiant|hot|great|good|nice)|looks? (?:good|great|amazing|stunning|beautiful|gorgeous|incredible|nice|perfect) on you|(?:your|her|his|their) (?:hair|eyes|lips|smile|face|cheeks?|neck|shoulders?|arms?|chest|waist|hips?|thighs?|legs?|feet|ankles?|figure|curves?|skin|dress|skirt|blouse|neckline|outfit|heels|stockings?)\b)/i;

const INTIMATE_RE =
  /\b(?:kiss(?:es|ed|ing)?|taste(?:s|d)?|tasting|lick(?:s|ed|ing)?|nibble(?:s|d|ing)?|undress(?:es|ed|ing)?|strip(?:s|ped|ping)?|naked|bare(?:s|d)? (?:skin|chest|body)?|slip(?:s|ped)? (?:off|out of)|pull(?:s|ed)? off (?:your|her|his|their|my)|bite(?:s)? (?:your|her|his|their) (?:lip|neck)|breath(?:e|es)? against|mouth(?:es|ed)? (?:at|on))\b/i;

/** Current-event policy for proximity, touch, and intimacy cues. */
function hasCurrentActionMatch(sentence: string, pattern: RegExp): boolean {
  return indexedMatches(sentence, pattern).some((match) => {
    const flags = chatEvidenceCandidateFlags(sentence, match.index);
    return !flags.question && !flags.negated && !flags.irrealis && !flags.historical;
  });
}

export interface ChatCueDetectionContext {
  /** Storyteller-mode text is authored story, not a player body performing the cue. */
  readonly narratorInput?: boolean;
}

export function detectChatCue(input: string, context: ChatCueDetectionContext = {}): ChatCueHint {
  const physicalSentences = context.narratorInput ? [] : chatEvidenceSentences(input, ["narration"]);
  // Appearance attention may be narrated or directly spoken/texted. It is not a
  // physical-action premise, but questions/irrealis/history still do not earn it.
  const attentionSentences = context.narratorInput
    ? []
    : chatEvidenceSentences(input, ["narration", "speech", "comms", "styled"]);
  return {
    proximity: physicalSentences.some(({ text }) => hasCurrentActionMatch(text, PROXIMITY_RE)),
    touch: physicalSentences.some(({ text }) => hasCurrentActionMatch(text, TOUCH_RE)),
    intimate: physicalSentences.some(({ text }) => hasCurrentActionMatch(text, INTIMATE_RE)),
    attention: attentionSentences.some(({ text }) =>
      indexedMatches(text, ATTENTION_RE).some((match) => {
        const flags = chatEvidenceCandidateFlags(text, match.index);
        // "can't stop staring" is an explicit positive arm in ATTENTION_RE, so
        // negation is deliberately not a blanket attention veto.
        return !flags.question && !flags.irrealis && !flags.historical;
      }),
    ),
  };
}

/**
 * The deterministic per-turn sensory allowance — the chat-lane analogue of the
 * session's exposure mask (`exposureRules`,
 * prompts/narrative.ts): ONE binding per-turn statement of what person-level sensory /
 * appearance detail may land, instead of four scattered "one cue, earned" teachings.
 * - `focused_description` — a sense-targeted beat (`detectSensoryFocus` fired); the
 *   Sensory-focus block carries the grant.
 * - `close_range_hook` — the beat closes distance or turns intimate (cue arms that
 *   used to trigger old rule 11 / the cue-invite line).
 * - `visual_accent` — the player's attention is on the character's appearance (the
 *   old rule 12 attention arm; sight carries at any distance).
 * - `none` — an ordinary distant exchange: no person-level sensory detail is earned.
 */
export type ChatSensoryAllowance = "none" | "visual_accent" | "close_range_hook" | "focused_description";

/**
 * Map the turn's existing detector reads to the allowance — pure, no new signal:
 * this only centralizes the decision the prompt used to restate as prose in four
 * places. Arousal alone deliberately does NOT raise the allowance (a distant
 * conversation stays distant however keyed-up the character is).
 */
export function deriveChatSensoryAllowance(args: {
  cue: ChatCueHint | null;
  sensoryFocus: SensoryFocusHint | null;
}): ChatSensoryAllowance {
  if (args.sensoryFocus) return "focused_description";
  if (args.cue?.intimate || args.cue?.touch || args.cue?.proximity) return "close_range_hook";
  if (args.cue?.attention) return "visual_accent";
  return "none";
}
