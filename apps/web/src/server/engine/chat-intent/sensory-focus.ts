/* Sense-targeted focus: bind one player action to an owned region or garment. */

import {
  chatEvidenceCandidateFlags,
  chatEvidenceSentences,
  normalizeChatEvidenceText,
} from "@/lib/chat-input-evidence";
import { escapeRegExp, indexedMatches, type IndexedRegexMatch } from "./text-matches";

/** Which sense the player's beat brings to bear. */
export type SensoryFocusSense = "smell" | "taste" | "touch" | "study";

export interface SensoryFocusHint {
  sense: SensoryFocusSense;
  /** The matched body-region / garment noun, as written (lowercased). */
  target: string;
  /** Whether the target is intimate anatomy (gates the intimate-attribute surfacing). */
  intimate: boolean;
  /**
   * The body-registry term the target resolves to — the prompt builder joins it to the
   * region's own authored attributes via `expandBodyTarget`,
   * so "foot" surfaces `feet.smell`, not just the generic scent baseline. Absent for
   * garment targets (a dress has no anatomy to expand) and unmapped colloquialisms.
   */
  region?: string;
  /** The present roster member the target owner resolved to, when context was supplied. */
  targetCharacterId?: string;
  /** Detector provenance: only ordinary player narration can produce a focus premise. */
  source?: "player_narration";
}

export interface SensoryFocusCharacter {
  readonly id: string;
  readonly name: string;
  readonly aliases: readonly string[];
}

export interface SensoryFocusDetectionContext {
  /** PRESENT roster only. Pronouns fail closed unless this contains exactly one member. */
  readonly characters?: readonly SensoryFocusCharacter[];
  /** Storyteller narration is authored story, never evidence that the player performed an action. */
  readonly narratorInput?: boolean;
}

const SMELL_RE =
  /\b(?:smell(?:s|ing|ed)?|sniff(?:s|ing|ed)?|inhal(?:e|es|ing|ed)|breathe(?:s)? (?:in|deep)|breathing (?:in|deep)|(?:the )?scent of|nose(?:s)? (?:at|against))\b/i;
const TASTE_RE =
  /\b(?:taste(?:s|d)?|tasting|lick(?:s|ing|ed)?|(?:my|your|her|his|their) tongue|tongue(?:s|d)? (?:at|against|over|along)|mouth(?:s|ed)? (?:at|on))\b/i;
const TOUCH_FOCUS_RE =
  /\b(?:touch(?:es|ing|ed)?|feel(?:s|ing)?|felt|stroke(?:s|d|ing)?|caress(?:es|ed|ing)?|trace(?:s|d)?|tracing|cup(?:s|ped|ping)?|grips?|gripp(?:ed|ing)|grope(?:s|d|ing)?|squeeze(?:s|d|zing)?|fondle(?:s|d|ing)?|palm(?:s|ed|ing)?|graze(?:s|d)?|run(?:s|ning)? (?:a |my |your |her |his |their )?(?:hand|fingers|palm|fingertips|thumb))\b/i;
const STUDY_RE =
  /\b(?:study(?:ing|ies)?|studied|examine(?:s|d)?|examining|inspect(?:s|ing|ed)?|scrutiniz(?:e|es|ed|ing)|look(?:s|ing|ed)? (?:closely|over)|takes? in|taking in|drink(?:s|ing)? in|drank in)\b/i;

// Target vocabularies only. Ownership is resolved positionally below, so the player's
// own hand in "run my fingers along your collarbone" is rejected while the character's
// collarbone remains eligible.
/** Intimate anatomy nouns — a match sets `intimate`, gating the intimate-attribute surfacing. */
const INTIMATE_TARGET_RE =
  /\b(breasts?|nipples?|cleavage|vulva|pussy|cunt|clit(?:oris)?|labia|folds|penis|cock|dick|shaft|balls|testicles?|groin|crotch|anus|ass|arse|buttocks?|butt|rear|panties|thong|lingerie)\b/gi;
/** Everyday body-region + garment nouns the sense can land on. */
const BODY_TARGET_RE =
  /\b(hair|neck|throat|nape|collarbones?|shoulders?|skin|cheeks?|jaw|chin|forehead|temples?|ears?|eyes?|nose|lips?|mouth|wrists?|hands?|palms?|fingers?|knuckles?|forearms?|arms?|chest|waist|midriff|tummy|abdomen|hips?|thighs?|legs?|knees?|calves|calf|ankles?|feet|foot|soles?|heels?|toes?|back|spine|tail|wings?|horns?|stomach|belly|navel|face|dress|skirt|blouse|shirt|sweater|collar|neckline|sleeves?|stockings?|lace|hem|bodice|corset|bra|scarf|coat|jacket)\b/gi;

/**
 * Colloquial intimate noun → the body-registry region it names, for the hint's `region`.
 * Intimate garments (panties, thong) map to the region they cover — a sense brought to
 * them is colloquially about that region's senses; `lingerie` stays garment-only.
 */
const INTIMATE_REGION_BY_NOUN: Readonly<Record<string, string>> = {
  breast: "breasts",
  breasts: "breasts",
  nipple: "nipples",
  nipples: "nipples",
  cleavage: "breasts",
  vulva: "vulva",
  pussy: "vulva",
  cunt: "vulva",
  folds: "vulva",
  labia: "vulva",
  clit: "clitoris",
  clitoris: "clitoris",
  penis: "penis",
  cock: "penis",
  dick: "penis",
  shaft: "penis",
  balls: "testicles",
  testicle: "testicles",
  testicles: "testicles",
  groin: "groin",
  crotch: "groin",
  anus: "anus",
  ass: "buttocks",
  arse: "buttocks",
  butt: "buttocks",
  buttock: "buttocks",
  buttocks: "buttocks",
  rear: "buttocks",
  panties: "groin",
  thong: "groin",
};

/**
 * Everyday nouns that are NOT registry terms themselves → the registry term whose
 * attributes they colloquially read from ("throat" → neck, "sole" → feet). Nouns
 * absent here pass through as-is — `expandBodyTarget` resolves registry ids, labels,
 * singulars, and its own colloquial map ("mouth", "figure").
 */
const EVERYDAY_REGION_BY_NOUN: Readonly<Record<string, string>> = {
  throat: "neck",
  nape: "neck",
  collarbone: "shoulders",
  collarbones: "shoulders",
  cheek: "face",
  cheeks: "face",
  jaw: "face",
  chin: "face",
  forehead: "face",
  temple: "face",
  temples: "face",
  knuckle: "fingers",
  knuckles: "fingers",
  palm: "hands",
  palms: "hands",
  spine: "back",
  stomach: "waist",
  belly: "waist",
  navel: "waist",
  tummy: "waist",
  midriff: "waist",
  abdomen: "waist",
  sole: "feet",
  soles: "feet",
  heel: "feet",
  heels: "feet",
  knee: "legs",
  knees: "legs",
};

/** Garment nouns — no anatomy to expand, so the hint carries no `region`. */
const GARMENT_NOUNS: ReadonlySet<string> = new Set([
  "dress",
  "skirt",
  "blouse",
  "shirt",
  "sweater",
  "collar",
  "neckline",
  "sleeve",
  "sleeves",
  "stocking",
  "stockings",
  "lace",
  "hem",
  "bodice",
  "corset",
  "bra",
  "scarf",
  "coat",
  "jacket",
  "lingerie",
]);

/**
 * Detect a sense-targeted beat in the player's input (scope guard): a smell/taste/touch/study
 * verb aimed at a specific body region or garment. Returns the sense + the matched target
 * (intimate-flagged, region-resolved) or null when there is no verb-and-target pair — the
 * block is deliberately sense×TARGET, so a bare "I feel nervous" never fires. Regex-first and
 * pure; the builder joins `region` to the character's authored per-location sensory values.
 */
interface ResolvedTargetOwner {
  readonly targetCharacterId?: string;
}

interface FocusTargetCandidate extends ResolvedTargetOwner {
  readonly index: number;
  readonly end: number;
  readonly target: string;
  readonly intimate: boolean;
  readonly region?: string;
}

interface FocusSenseCandidate extends IndexedRegexMatch {
  readonly sense: SensoryFocusSense;
}

const OTHER_OWNER_TOKENS = ["your", "her", "his", "their"] as const;
const OTHER_OWNER_TOKEN_SET: ReadonlySet<string> = new Set(OTHER_OWNER_TOKENS);
const SELF_OWNER_TOKENS = new Set(["my", "our"]);
const PAIR_BARRIER_RE =
  /[.!?;:\n]|\b(?:while|whereas|although|because|unless|before|after|as|but|yet)\b|\band\s+(?:the|a|an|she|he|they|it|that|this|those|these)\b/iu;

function sensoryOwnerSource(context: SensoryFocusDetectionContext): string {
  const names = (context.characters ?? [])
    .flatMap((character) => [character.name, ...character.aliases])
    .map((name) => name.trim())
    .filter(Boolean)
    .sort((a, b) => b.length - a.length)
    .map((name) => `${escapeRegExp(name)}['’]s`);
  return [...OTHER_OWNER_TOKENS, ...SELF_OWNER_TOKENS, ...names].join("|");
}

function resolveSensoryOwner(
  owner: string,
  context: SensoryFocusDetectionContext,
): ResolvedTargetOwner | null {
  const token = normalizeChatEvidenceText(owner).trim().replace(/'s$/iu, "").toLowerCase();
  if (SELF_OWNER_TOKENS.has(token)) return null;
  const named = (context.characters ?? []).find(
    (character) =>
      character.name.trim().toLowerCase() === token ||
      character.aliases.some((alias) => alias.trim().toLowerCase() === token),
  );
  if (named) return { targetCharacterId: named.id };
  if (!OTHER_OWNER_TOKEN_SET.has(token)) return null;
  if (context.characters === undefined) return {};
  const sole = context.characters.length === 1 ? context.characters[0] : undefined;
  return sole ? { targetCharacterId: sole.id } : null;
}

function targetOwner(
  sentence: string,
  match: IndexedRegexMatch,
  context: SensoryFocusDetectionContext,
): ResolvedTargetOwner | null {
  const source = sensoryOwnerSource(context);
  const left = sentence.slice(Math.max(0, match.index - 80), match.index);
  // Allow a short adjective/material phrase between the owner and noun:
  // "her dark silk dress". Resolve the nearest owner token so the `your` in
  // "run my fingers along your collarbone" beats the earlier `my`.
  const ownerMatcher = new RegExp(`\\b(${source})\\b`, "giu");
  const ownerMatches = [...left.matchAll(ownerMatcher)];
  const nearest = ownerMatches.at(-1);
  if (nearest?.index !== undefined && nearest[0] && nearest[1]) {
    const afterOwner = left.slice(nearest.index + nearest[0].length);
    if (/^(?:\s+[\p{L}'-]+){0,3}\s*$/iu.test(afterOwner)) {
      return resolveSensoryOwner(nearest[1], context);
    }
  }
  // Partitive nouns keep the named region as the focus: "the sole of her foot"
  // returns `sole`, with ownership proved by the phrase to its right.
  const right = sentence.slice(match.end, Math.min(sentence.length, match.end + 60));
  const partitive = new RegExp(`^\\s+(?:of|on|at)\\s+(?:the\\s+)?(${source})\\b`, "iu").exec(right)?.[1];
  return partitive ? resolveSensoryOwner(partitive, context) : null;
}

function sensoryTargets(
  sentence: string,
  context: SensoryFocusDetectionContext,
): readonly FocusTargetCandidate[] {
  const candidates: FocusTargetCandidate[] = [];
  for (const [pattern, intimate] of [
    [INTIMATE_TARGET_RE, true],
    [BODY_TARGET_RE, false],
  ] as const) {
    for (const match of indexedMatches(sentence, pattern)) {
      const owner = targetOwner(sentence, match, context);
      if (!owner) continue;
      const target = match.text.toLowerCase();
      const region = intimate
        ? INTIMATE_REGION_BY_NOUN[target]
        : GARMENT_NOUNS.has(target)
          ? undefined
          : (EVERYDAY_REGION_BY_NOUN[target] ?? target);
      candidates.push({
        index: match.index,
        end: match.end,
        target,
        intimate,
        ...(region ? { region } : {}),
        ...(owner.targetCharacterId ? { targetCharacterId: owner.targetCharacterId } : {}),
      });
    }
  }
  return candidates;
}

function playerPerformsSenseAction(
  sentence: string,
  candidate: FocusSenseCandidate,
  context: SensoryFocusDetectionContext,
): boolean {
  const before = sentence.slice(0, candidate.index);
  const clause = before.split(/[,;:]|\b(?:and|but|while|whereas|as|then)\b/iu).at(-1) ?? before;
  const namedSubjects = (context.characters ?? [])
    .flatMap((character) => [character.name, ...character.aliases])
    .map((name) => name.trim())
    .filter(Boolean)
    .sort((a, b) => b.length - a.length)
    .map(escapeRegExp);
  const thirdPersonSource = ["she", "he", "they", "you", ...namedSubjects].join("|");
  if (new RegExp(`\\b(?:${thirdPersonSource})(?:\\s+[\\p{L}'-]+){0,3}\\s*$`, "iu").test(clause)) return false;
  const throughCandidate = sentence.slice(0, candidate.end);
  if (/\b(?:i|we|my|our)\b/iu.test(throughCandidate)) return true;
  // Leading participial narration is common RP grammar: "Touching her cheek, I
  // smile." It is still player-owned when the sentence supplies a first-person
  // subject immediately afterward.
  return candidate.index === 0 && /\b(?:i|we)\b/iu.test(sentence.slice(candidate.end));
}

function locallyBound(candidate: FocusSenseCandidate, target: FocusTargetCandidate, sentence: string): boolean {
  const betweenStart = Math.min(candidate.end, target.end);
  const betweenEnd = Math.max(candidate.index, target.index);
  const between = sentence.slice(betweenStart, betweenEnd);
  if (PAIR_BARRIER_RE.test(between)) return false;
  const wordCount = between.split(/\s+/u).filter(Boolean).length;
  return wordCount <= 8;
}

function senseCandidates(sentence: string): readonly FocusSenseCandidate[] {
  const candidates: FocusSenseCandidate[] = [];
  for (const [sense, pattern] of [
    ["smell", SMELL_RE],
    ["taste", TASTE_RE],
    ["touch", TOUCH_FOCUS_RE],
    ["study", STUDY_RE],
  ] as const) {
    candidates.push(...indexedMatches(sentence, pattern).map((match) => ({ ...match, sense })));
  }
  return candidates.sort((a, b) => a.index - b.index);
}

export function detectSensoryFocus(
  input: string,
  context: SensoryFocusDetectionContext = {},
): SensoryFocusHint | null {
  if (context.narratorInput) return null;
  for (const { text: rawSentence } of chatEvidenceSentences(input, ["narration"])) {
    const sentence = normalizeChatEvidenceText(rawSentence);
    const targets = sensoryTargets(sentence, context);
    if (!targets.length) continue;
    for (const candidate of senseCandidates(sentence)) {
      const flags = chatEvidenceCandidateFlags(sentence, candidate.index);
      if (flags.question || flags.negated || flags.irrealis || flags.historical) continue;
      if (!playerPerformsSenseAction(sentence, candidate, context)) continue;
      const target = targets
        .filter((entry) => locallyBound(candidate, entry, sentence))
        .sort((a, b) => {
          const distanceA = Math.max(a.index - candidate.end, candidate.index - a.end, 0);
          const distanceB = Math.max(b.index - candidate.end, candidate.index - b.end, 0);
          return distanceA - distanceB || a.index - b.index;
        })[0];
      if (!target) continue;
      const hint: SensoryFocusHint = {
        sense: candidate.sense,
        target: target.target,
        intimate: target.intimate,
        ...(target.region ? { region: target.region } : {}),
        ...(target.targetCharacterId ? { targetCharacterId: target.targetCharacterId } : {}),
      };
      return context.characters !== undefined ? { ...hint, source: "player_narration" } : hint;
    }
  }
  return null;
}
