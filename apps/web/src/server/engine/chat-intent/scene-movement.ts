import {
  chatEvidenceCandidateIsHistorical,
  chatEvidenceSentences,
  hasChatEvidenceIrrealis,
  hasChatEvidenceNegation,
} from "@/lib/chat-input-evidence";
import {
  sceneDestinationIndex,
  sceneEstablishedPlaceNames,
  sceneObjectIsGesture,
  type SceneDestinationOutcome,
  type SceneMovementPlace,
} from "./movement-destination";
import {
  sceneNameMatches,
  sceneObjectIsPlayer,
  scenePlayerNameForms,
  sceneSubjectIndex,
  sceneSubjectIsPlayer,
  type SceneSentenceReadContext,
  type SceneSubjectIndex,
} from "./movement-subject";
import { SCENE_MOVE_VERBS, sceneTokens, sceneWordSet, type SceneToken } from "./movement-tokens";

// A deterministic, token-level reading of every movement verb in the line (#330): pure,
// with no model call. Each verb answers three questions, each by a small structural rule
// rather than one wide regex whose capture has to be patched clause by clause:
//
// 1. WHERE TO — the noun phrase after the verb's FIRST destination preposition, cut at the
//    first function word ("to her desk and lean against it" → `desk`, "to the table by the
//    window" → `table`), or an adverbial destination ("outside"). A preposition that no
//    determiner follows ends the read: "walk over to talk", "go to bed", "walk over to Wren".
//    A verbless coordinated segment that opens on a path word continues the SAME verb's
//    motion to its own destination ("walk past her and into the kitchen", "…, then through
//    to the kitchen"); a coordinated clause with its own subject or verb never does.
// 2. WHAT KIND — a place; a position WITHIN the current place (furniture, a fixture — owner
//    ruling on #330, 2026-09-27); or no destination at all: a body part, a garment, or an
//    abstraction ("my hand to her thigh", "into my dress", "to an agreement") is a gesture
//    or an idiom, never locomotion.
// 3. WHOSE BODY MOVES — the verb's own subject (the nearest nominal before it in its
//    clause), else the subject SHARED from the previous clause ("the bartender nods and
//    walks …"), else — only when nothing precedes the verb in its sentence — the imperative
//    player; or a player direct object ("she leads ME …"). Player input must move the
//    player; storyteller input is authorized scene authoring, so any mover relocates it.
//
// The LAST place change in the line wins (where the bodies end the turn: "walk to the
// kitchen …, then carry it back to the living room"), and a within-place move is reported
// only when the line has no place change at all.

export interface SceneMovementContext {
  /**
   * The chat's scene-memory places (`ChatSceneMemory.places`, current place included). A
   * destination naming an ESTABLISHED place — one the fiction gave at least one detail or
   * connection — is a place whatever its head noun (a nook called "the Reading Desk"). A bare
   * stub (no details, no connections) earns no such exemption: a stub named "desk" is exactly
   * what an earlier mis-read minted, and exempting it would keep the furniture read a room.
   */
  readonly knownPlaces?: readonly SceneMovementPlace[];
  /**
   * Storyteller (narrator-mode) input: authorized scene authoring, so any subject's movement
   * may relocate the scene. It is never the player's own POV (`supporting-cast.md`), so there
   * only "you" and the persona's name denote the player — and only a move of the player
   * reports a within-place move.
   */
  readonly narratorInput?: boolean;
  /** The player's persona name (and any aliases): in player input, the player's own subject. */
  readonly playerNames?: readonly string[];
}

/** Matches the API's MESSAGE_CONTENT_MAX UTF-16 limit; longer direct calls degrade explicitly. */
export const SCENE_MOVEMENT_MAX_INPUT_CHARS = 100_000;

export type SceneMovementRead =
  | { readonly place: string | null; readonly withinPlace: string | null; readonly status: "read" }
  | { readonly place: null; readonly withinPlace: null; readonly status: "input_too_large" };

/** "make my way" / "made our way": one of these, a possessive, then "way". */
const SCENE_MAKE_WAY_VERBS = sceneWordSet("make makes making made");
const SCENE_POSSESSIVES = sceneWordSet("my your his her their our its");

interface SceneReadContext {
  readonly narratorInput: boolean;
  /** Lowercased word sequences that name the player (full name, then a given-name form). */
  readonly names: readonly (readonly string[])[];
  /** Normalized names of established (non-stub) places. */
  readonly established: ReadonlySet<string>;
}

interface SceneMoveCandidate extends SceneDestinationOutcome {
  /** The player's own body moves (subject or direct object) — not merely a third party's. */
  readonly playerMoves: boolean;
}

function sceneMoveCandidatesAt(
  sentence: string,
  tokens: readonly SceneToken[],
  v: number,
  subjectIndex: SceneSubjectIndex,
  destinationIndex: readonly SceneDestinationOutcome[],
  sentenceFlags: { readonly question: boolean; readonly negated: boolean; readonly irrealis: boolean },
  read: SceneSentenceReadContext,
): SceneMoveCandidate | null {
  const verb = tokens[v];
  if (verb === undefined) return null;
  const makesWay =
    SCENE_MAKE_WAY_VERBS.has(verb.text) &&
    SCENE_POSSESSIVES.has(tokens[v + 1]?.text ?? "") &&
    tokens[v + 2]?.text === "way";
  if (!SCENE_MOVE_VERBS.has(verb.text) && !makesWay) return null;
  if (sentenceFlags.question || sentenceFlags.negated || sentenceFlags.irrealis ||
    chatEvidenceCandidateIsHistorical(sentence, verb.index)) return null;
  const objectAt = makesWay ? null : v + 1;
  if (objectAt !== null && sceneObjectIsGesture(tokens, objectAt)) return null;

  const destination = destinationIndex[makesWay ? v + 3 : v + 1];
  if (destination === undefined || (destination.place === null && destination.withinPlace === null)) return null;

  // One mover for the verb's whole path, continuations included.
  const playerMoves =
    (objectAt !== null && sceneObjectIsPlayer(tokens, objectAt, read)) || sceneSubjectIsPlayer(tokens, v, subjectIndex, read);
  return { ...destination, playerMoves };
}

/**
 * The one read both exported detectors and the pipeline derive from, so they can never
 * disagree: every movement verb in the line's narration, the last place change the line
 * establishes, and — only when there is none — the player's last within-place move.
 *
 * The raw UTF-16-code-unit guard comes before evidence normalization and span parsing. An
 * over-budget input deliberately reports no movement rather than truncating or otherwise
 * changing the player line that the rest of the exchange persists and narrates from.
 */
export function readSceneMovement(
  input: string,
  context: SceneMovementContext = {},
): SceneMovementRead {
  if (input.length > SCENE_MOVEMENT_MAX_INPUT_CHARS) {
    return { place: null, withinPlace: null, status: "input_too_large" };
  }
  const read: SceneReadContext = {
    narratorInput: context.narratorInput === true,
    names: scenePlayerNameForms(context.playerNames),
    established: sceneEstablishedPlaceNames(context.knownPlaces),
  };
  let place: string | null = null;
  let withinPlace: string | null = null;
  for (const { text } of chatEvidenceSentences(input, ["narration"])) {
    const tokens = sceneTokens(text);
    const firstWord = tokens.findIndex((token) => token.word);
    const names = sceneNameMatches(tokens, read.names);
    const sentenceRead = { ...read, nameAt: names.at, nameEndsAt: names.endsAt };
    const subjectIndex = sceneSubjectIndex(tokens, firstWord, sentenceRead);
    const destinationIndex = sceneDestinationIndex(tokens, sentenceRead);
    const sentenceFlags = {
      question: text.includes("?"),
      negated: hasChatEvidenceNegation(text),
      irrealis: hasChatEvidenceIrrealis(text),
    };
    for (let v = 0; v < tokens.length; v += 1) {
      const candidate = sceneMoveCandidatesAt(text, tokens, v, subjectIndex, destinationIndex, sentenceFlags, sentenceRead);
      if (candidate === null) continue;
      if (candidate.playerMoves && candidate.withinPlace !== null) withinPlace = candidate.withinPlace;
      if ((candidate.playerMoves || read.narratorInput) && candidate.place !== null) place = candidate.place;
    }
  }
  return { place, withinPlace: place === null ? withinPlace : null, status: "read" };
}

/**
 * Deterministic movement/arrival read of the turn's input (chat scene memory): the place
 * ("kitchen", "outside", "back garden") the line moves the scene to, or null. The route feeds
 * it to `switchScenePlace` BEFORE the prompt builds so this turn's Scene injection is right.
 * In player input only the player's own move counts — an unrelated third party's errand
 * narrated in passing ("the bartender walks back to the back room") settles nothing (#330);
 * storyteller input is authorized scene authoring and may move the scene through anyone. A
 * move onto furniture or a fixture within the current place ("I walk over to the desk") is
 * never a place change (owner ruling on #330, 2026-09-27) — `detectWithinPlaceMovement`
 * carries that signal instead.
 */
export function detectSceneMovement(input: string, context: SceneMovementContext = {}): string | null {
  return readSceneMovement(input, context).place;
}

/**
 * The sibling read for the player's own move onto furniture or a fixture within the current
 * place ("I walk over to the desk", "I carry my drink over to the counter") — its name, or
 * null. The scene does NOT change (no stub place, no `current` switch), but the player's own
 * body crossed the room: the route ends the player's held contacts and clears the player's
 * pair proximity to unknown without a place change (owner ruling on #330, 2026-09-27). Null
 * whenever the same line changes place (`detectSceneMovement` — that end is the blanket one),
 * and in storyteller input unless the mover is the player ("you", the persona's name).
 */
export function detectWithinPlaceMovement(input: string, context: SceneMovementContext = {}): string | null {
  return readSceneMovement(input, context).withinPlace;
}
