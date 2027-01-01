/* Resolve path continuations and classify destinations as places, fixtures, or non-movement. */

import {
  SCENE_NP_DETERMINERS,
  SCENE_NP_STOP,
  sceneIsBoundary,
  sceneTokens,
  sceneWordSet,
  type SceneToken,
} from "./movement-tokens";

/** A destination noun phrase follows one of these ("over to", "back into" end in them). */
const SCENE_DEST_PREPOSITIONS = sceneWordSet("to into onto toward towards");
/** What must follow the preposition for a noun-phrase destination. */
const SCENE_DEST_DETERMINERS = sceneWordSet("the a an my your his her their our");
/** Adverbial destinations ("we head outside", "let's go upstairs"); "out back"/"out front" too. */
const SCENE_BARE_DESTINATIONS = sceneWordSet("outside inside indoors outdoors upstairs downstairs");
/**
 * First words of a verbless segment that continues the previous verb's path ("… and INTO the
 * kitchen", "… and OUT to the patio", "…, then THROUGH to the kitchen").
 */
const SCENE_PATH_WORDS = sceneWordSet(`
  to into onto toward towards out back over down up through past across along around away in
  inside outside indoors outdoors upstairs downstairs straight right
`);
/** What may join a path continuation to its verb: a comma or dash, "and", "then". */
const SCENE_CONTINUATION_JOINS = sceneWordSet(", \u2013 \u2014 - and then");

/** A pronoun object after "inside"/"outside" makes it a preposition to a person ("slip inside her"). */
const SCENE_OBJECT_PRONOUNS = sceneWordSet("me you him them us it");

/**
 * Trailing words dropped from a destination phrase ("the bathroom real quick" → `bathroom`,
 * "the table next to the window" → `table`); "next" opens a phrase fine ("the next room").
 */
const SCENE_NP_TRAILING = sceneWordSet("first quick fast real next");
/** "the second floor" is a storey, not the floor underfoot. */
const SCENE_STOREY_MODIFIERS = sceneWordSet("first second third fourth fifth sixth top ground upper lower main bottom next");

/**
 * Furniture, fixtures, and positions a beat can cross to without leaving the current place
 * ("walk over to the desk", "carry it to the counter", "retreat to the corner"): a
 * destination whose head noun is one of these is a WITHIN-place move. Kept to obvious
 * furniture/fixtures on purpose — room-type nouns ("back room", "kitchen", "garden",
 * "study") are never here, so a genuinely new place still establishes. Not exhaustive: a
 * miss is the soft error the archivist reconciles post-turn.
 */
const SCENE_FIXTURE_NOUNS = sceneWordSet(`
  desk chair armchair table bed couch sofa bench stool barstool counter sink tub bathtub bath shower toilet
  stove oven fridge refrigerator shelf shelves bookshelf bookcase cabinet drawer dresser mirror nightstand
  ottoman rug carpet cushion pillow blanket covers sheets window windowsill sill ledge door doorway
  doorframe threshold wall floor ceiling fireplace hearth mantel mantle wardrobe vanity seat seats booth
  stairs staircase railing banister lamp piano easel recliner loveseat futon chaise hammock cot crib
  headboard bedside curtains corner middle center centre
`);
/**
 * Body parts, garments, and the gaze: as a destination ("to her thigh", "into my dress",
 * "into her arms") or as the thing a verb moves ("I move my hand …", "I follow her gaze …")
 * they make the line a gesture, never locomotion — no place change and no within-place move.
 */
const SCENE_GESTURE_NOUNS = sceneWordSet(`
  hand hands finger fingers fingertip fingertips palm palms thumb thumbs knuckles wrist wrists arm arms
  elbow shoulder shoulders neck throat nape head face cheek cheeks chin jaw lip lips mouth tongue ear ears
  forehead temple hair chest breast breasts nipple nipples heart waist hip hips thigh thighs leg legs knee
  knees lap foot feet toes ankle ankles stomach belly navel side body skin spine collarbone ass butt groin
  crotch gaze eye eyes glance stare attention focus
  dress shirt t-shirt jeans pants trousers skirt robe gown nightgown pajamas pyjamas clothes clothing outfit
  sweater hoodie jacket coat shoes heels boots socks stockings lingerie underwear panties bra bikini
  swimsuit uniform costume blouse tights shorts leggings suit
`);
/** Figurative destinations ("come to an agreement", "bring her to the edge"): an idiom, never a place. */
const SCENE_ABSTRACT_NOUNS = sceneWordSet(`
  agreement understanding conclusion decision realization compromise stop halt standstill end close finish
  edge brink point topic subject matter question idea truth senses terms rescue aid limit extreme
`);

/** One place from the chat's scene memory, as the movement read needs it. */
export interface SceneMovementPlace {
  readonly name: string;
  readonly details: readonly string[];
  readonly connections: readonly string[];
}

interface SceneDestinationContext {
  readonly established: ReadonlySet<string>;
}

/** Up to three words after a determiner, cut at the first function word or clause boundary. */
function sceneNounPhrase(tokens: readonly SceneToken[], from: number): string[] {
  const words: string[] = [];
  for (let k = from; k < tokens.length && words.length < 3; k += 1) {
    const token = tokens[k];
    if (token === undefined || sceneIsBoundary(token) || SCENE_NP_STOP.has(token.text)) break;
    words.push(token.text);
  }
  while (words.length > 1) {
    const last = words.at(-1);
    if (last === undefined || !(SCENE_NP_TRAILING.has(last) || (last.length >= 5 && last.endsWith("ly")))) break;
    words.pop();
  }
  return words;
}

/** "I move my hand …", "I follow her gaze …": the verb moves a body part, not a body. */
export function sceneObjectIsGesture(tokens: readonly SceneToken[], at: number): boolean {
  const determiner = tokens[at];
  if (determiner === undefined || !SCENE_NP_DETERMINERS.has(determiner.text)) return false;
  const head = sceneNounPhrase(tokens, at + 1).at(-1);
  return head !== undefined && SCENE_GESTURE_NOUNS.has(head);
}

/** "inside her", "inside of him": a preposition with a person object, never a destination. */
function sceneBareIsIntoAPerson(tokens: readonly SceneToken[], from: number): boolean {
  const at = tokens[from]?.text === "of" ? from + 1 : from;
  const object = tokens[at];
  if (object === undefined || !object.word) return false;
  if (SCENE_OBJECT_PRONOUNS.has(object.text)) return true;
  if (object.text !== "her") return false;
  const after = tokens[at + 1];
  return after === undefined || sceneIsBoundary(after) || SCENE_NP_STOP.has(after.text);
}

function sceneBareDestinationAt(tokens: readonly SceneToken[], k: number): string | null {
  const token = tokens[k];
  if (token === undefined) return null;
  if (token.text === "out") {
    const next = tokens[k + 1];
    return next !== undefined && (next.text === "back" || next.text === "front") ? `out ${next.text}` : null;
  }
  if (!SCENE_BARE_DESTINATIONS.has(token.text)) return null;
  return sceneBareIsIntoAPerson(tokens, k + 1) ? null : token.text;
}

interface SceneDestinationWords {
  /** The noun phrase after the first destination preposition, or null. */
  readonly phrase: readonly string[] | null;
  /** An adverbial destination seen before it ("outside"), or null. */
  readonly bare: string | null;
}

type SceneDestinationKind = "place" | "within_place";

/** Null for a gesture or an idiom (a body part, garment, or abstraction: no destination at all). */
function sceneDestinationKind(words: readonly string[], read: SceneDestinationContext): SceneDestinationKind | null {
  if (read.established.has(words.join(" "))) return "place";
  const head = words.at(-1);
  if (head === undefined || SCENE_GESTURE_NOUNS.has(head) || SCENE_ABSTRACT_NOUNS.has(head)) return null;
  if (!SCENE_FIXTURE_NOUNS.has(head)) return "place";
  const storey = head === "floor" && words.slice(0, -1).some((word) => SCENE_STOREY_MODIFIERS.has(word));
  return storey ? "place" : "within_place";
}

export function sceneEstablishedPlaceNames(places: readonly SceneMovementPlace[] | undefined): ReadonlySet<string> {
  const names = new Set<string>();
  for (const place of places ?? []) {
    if (place.details.length === 0 && place.connections.length === 0) continue;
    const words = sceneTokens(place.name)
      .filter((token) => token.word)
      .map((token) => token.text);
    if (words.length === 0) continue;
    names.add(words.join(" "));
    // "The Rusty Anchor" is reached as "to the rusty anchor".
    if (words[0] === "the" || words[0] === "a" || words[0] === "an") names.add(words.slice(1).join(" "));
  }
  return names;
}

/**
 * A place phrase wins; then an adverbial ("we head outside to the bench" leaves the room);
 * a furniture/fixture phrase is a within-place move only when nothing else names a place.
 */
function sceneChosenDestination(
  words: SceneDestinationWords,
  read: SceneDestinationContext,
  phraseCache: Map<readonly string[], { readonly name: string; readonly kind: SceneDestinationKind | null }>,
): { readonly name: string; readonly withinPlace: boolean } | null {
  const { phrase, bare } = words;
  let cached = phrase === null ? null : phraseCache.get(phrase);
  if (phrase !== null && cached === undefined) {
    cached = { name: phrase.join(" "), kind: sceneDestinationKind(phrase, read) };
    phraseCache.set(phrase, cached);
  }
  if (cached !== null && cached !== undefined && cached.kind === "place") {
    return { name: cached.name, withinPlace: false };
  }
  if (bare !== null) return { name: bare, withinPlace: false };
  if (cached !== null && cached !== undefined && cached.kind === "within_place") {
    return { name: cached.name, withinPlace: true };
  }
  return null;
}

export interface SceneDestinationOutcome {
  readonly place: string | null;
  readonly withinPlace: string | null;
}

/**
 * Reverse suffixes retain the first preposition and first preceding bare destination
 * in each segment. Each offset also retains only the LAST destination of each type
 * down its path-continuation chain; allocating a destination array per verb would
 * itself be quadratic on many verbs sharing a long path.
 */
export function sceneDestinationIndex(tokens: readonly SceneToken[], read: SceneDestinationContext): readonly SceneDestinationOutcome[] {
  const length = tokens.length;
  const emptyWords: SceneDestinationWords = { phrase: null, bare: null };
  const emptyOutcome: SceneDestinationOutcome = { place: null, withinPlace: null };
  const phraseCache = new Map<readonly string[], { readonly name: string; readonly kind: SceneDestinationKind | null }>();
  const suffix = new Array<SceneDestinationWords>(length + 1);
  const segmentEnd = new Array<number>(length + 1);
  const continuation = new Array<number | null>(length + 1);
  const outcome = new Array<SceneDestinationOutcome>(length + 1);
  suffix[length] = emptyWords;
  segmentEnd[length] = length;
  continuation[length] = null;
  outcome[length] = emptyOutcome;
  let nextWord = length;
  let allJoins = true;
  for (let k = length - 1; k >= 0; k -= 1) {
    const token = tokens[k];
    if (token === undefined) continue;
    if (sceneIsBoundary(token)) {
      allJoins = allJoins && SCENE_CONTINUATION_JOINS.has(token.text);
      continuation[k] = allJoins && SCENE_PATH_WORDS.has(tokens[nextWord]?.text ?? "") ? nextWord : null;
      segmentEnd[k] = k;
      suffix[k] = emptyWords;
    } else {
      nextWord = k;
      allJoins = true;
      continuation[k] = null;
      segmentEnd[k] = segmentEnd[k + 1] ?? length;
      if (SCENE_DEST_PREPOSITIONS.has(token.text)) {
        const determiner = tokens[k + 1];
        const phrase = determiner !== undefined && SCENE_DEST_DETERMINERS.has(determiner.text)
          ? sceneNounPhrase(tokens, k + 2)
          : [];
        suffix[k] = { phrase: phrase.length > 0 ? phrase : null, bare: null };
      } else {
        const following = suffix[k + 1] ?? emptyWords;
        suffix[k] = { phrase: following.phrase, bare: sceneBareDestinationAt(tokens, k) ?? following.bare };
      }
    }
    const selected = sceneChosenDestination(suffix[k] ?? emptyWords, read, phraseCache);
    const tailStart = continuation[segmentEnd[k] ?? length];
    const tail = tailStart === null || tailStart === undefined ? emptyOutcome : outcome[tailStart] ?? emptyOutcome;
    outcome[k] = {
      place: tail.place ?? (selected !== null && !selected.withinPlace ? selected.name : null),
      withinPlace: tail.withinPlace ?? (selected !== null && selected.withinPlace ? selected.name : null),
    };
  }
  return outcome;
}
