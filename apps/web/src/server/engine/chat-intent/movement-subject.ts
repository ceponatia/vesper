/* Determine who moves in each clause: the player as subject or direct object. */

import {
  SCENE_NP_DETERMINERS,
  SCENE_NP_STOP,
  SCENE_PERSONAL_PRONOUNS,
  SCENE_SUBJECT_SKIP_WORDS,
  sceneBaseWord,
  sceneIsBoundary,
  sceneIsCapitalized,
  sceneIsFunctionWord,
  sceneTokens,
  sceneWordSet,
  type SceneToken,
} from "./movement-tokens";

/** In player input, the words that put the player in a subject or object slot. */
const SCENE_PLAYER_SELF_WORDS = sceneWordSet("i me we us let's");

/** A sentence-initial word followed by one of these is an imperative verb ("Grab my keys"), not a name. */
const SCENE_OBJECT_LEAD = sceneWordSet(`
  the a an this that these those my your his her their our its some me you him them us it
  up down out off back over on in at to into onto toward towards away around through across along
  closer close forward aside inside outside
`);

type ScenePersonRole = "player" | "other";

export interface SceneSentenceReadContext {
  readonly narratorInput: boolean;
  /** Per-sentence KMP results; the first matching name form keeps its priority. */
  readonly nameAt: readonly number[];
  readonly nameEndsAt: readonly boolean[];
}

export function scenePlayerNameForms(names: readonly string[] | undefined): readonly (readonly string[])[] {
  const forms: string[][] = [];
  for (const name of names ?? []) {
    const words = sceneTokens(name)
      .filter((token) => token.word)
      .map((token) => token.text);
    const first = words[0];
    if (first === undefined || (words.length === 1 && first.length < 2)) continue;
    forms.push(words);
    // A given name alone ("Brian" for "Brian Grubba") — never a function word ("the visitor").
    if (words.length > 1 && first.length > 1 && !sceneIsFunctionWord(first)) forms.push([first]);
  }
  return forms;
}

/** How many tokens from `start` spell a player name (0 when none does). */
function sceneNameLengthAt(start: number, read: SceneSentenceReadContext): number {
  return read.nameAt[start] ?? 0;
}

function sceneNameEndsAt(end: number, read: SceneSentenceReadContext): boolean {
  return read.nameEndsAt[end] ?? false;
}

/** Mark every occurrence of each name form in one token pass per form. */
export function sceneNameMatches(tokens: readonly SceneToken[], forms: readonly (readonly string[])[]): {
  readonly at: readonly number[];
  readonly endsAt: readonly boolean[];
} {
  const at = new Array<number>(tokens.length).fill(0);
  const endsAt = new Array<boolean>(tokens.length).fill(false);
  for (const form of forms) {
    if (form.length === 0 || form.length > tokens.length) continue;
    const failure = new Array<number>(form.length).fill(0);
    for (let k = 1, matched = 0; k < form.length; k += 1) {
      while (matched > 0 && form[k] !== form[matched]) matched = failure[matched - 1] ?? 0;
      if (form[k] === form[matched]) matched += 1;
      failure[k] = matched;
    }
    let matched = 0;
    for (let k = 0; k < tokens.length; k += 1) {
      const token = tokens[k];
      if (token === undefined) continue;
      while (matched > 0 && (!token.word || token.text !== form[matched])) matched = failure[matched - 1] ?? 0;
      if (token.word && token.text === form[matched]) matched += 1;
      if (matched !== form.length) continue;
      const start = k - form.length + 1;
      const first = tokens[start];
      if (first !== undefined && (form.length !== 1 || !sceneIsFunctionWord(first.text) || sceneIsCapitalized(first))) {
        if (at[start] === 0) at[start] = form.length;
        endsAt[k] = true;
      }
      matched = failure[matched - 1] ?? 0;
    }
  }
  return { at, endsAt };
}

/**
 * Whose word this is. Player input: I/me/we/us/let's are the player and "you" is the
 * character (as the sensory read has it). Storyteller input is never the player's own POV,
 * so there "you" is the player and every first-person word is the storyteller's.
 */
function sceneWordRole(text: string, narratorInput: boolean): ScenePersonRole | null {
  const word = sceneBaseWord(text);
  if (narratorInput) {
    if (word === "you") return "player";
    return SCENE_PERSONAL_PRONOUNS.has(word) || word === "let's" ? "other" : null;
  }
  if (SCENE_PLAYER_SELF_WORDS.has(word)) return "player";
  return SCENE_PERSONAL_PRONOUNS.has(word) ? "other" : null;
}

/** "(the two) of us", "(both) of us" within the next three words. */
function sceneOfUsAfter(tokens: readonly SceneToken[], from: number): boolean {
  for (let k = from; k < from + 3; k += 1) {
    const token = tokens[k];
    if (token === undefined || sceneIsBoundary(token)) return false;
    if (token.text === "of") return tokens[k + 1]?.text === "us";
  }
  return false;
}

/** A lowercase word a determiner opens within three words is a noun ("the old bartender"). */
function sceneHeadsNounPhrase(tokens: readonly SceneToken[], k: number, from: number): boolean {
  for (let j = k - 1; j >= Math.max(from, k - 3); j -= 1) {
    const token = tokens[j];
    if (token === undefined) return false;
    if (SCENE_NP_DETERMINERS.has(token.text)) return true;
    if (sceneWordRole(token.text, false) !== null || SCENE_SUBJECT_SKIP_WORDS.has(token.text) || SCENE_NP_STOP.has(token.text)) {
      return false;
    }
  }
  return false;
}

/** The rightmost subject signal at one token; a clause prefix keeps the nearest one. */
function sceneSubjectAtToken(
  tokens: readonly SceneToken[],
  from: number,
  k: number,
  firstWord: number,
  read: SceneSentenceReadContext,
): ScenePersonRole | null {
  const token = tokens[k];
  if (token === undefined) return null;
  if (sceneNameEndsAt(k, read)) return "player";
  const role = sceneWordRole(token.text, read.narratorInput);
  if (role !== null) return role;
  if (SCENE_SUBJECT_SKIP_WORDS.has(sceneBaseWord(token.text))) return null;
  if (k === firstWord && token.text === "lets") return read.narratorInput ? "other" : "player";
  if (k === firstWord || sceneIsCapitalized(token) || SCENE_NP_DETERMINERS.has(token.text)) return "other";
  if (sceneHeadsNounPhrase(tokens, k, from)) return "other";
  return null;
}

/** An "-ly"/"-ing" word a pronoun, determiner, or name follows is an adverb ("Slowly the bartender …"). */
function sceneLeadingAdverb(tokens: readonly SceneToken[], k: number, narratorInput: boolean): boolean {
  const token = tokens[k];
  if (token === undefined || token.text.length < 5 || !/(?:ly|ing)$/u.test(token.text)) return false;
  const next = tokens[k + 1];
  return (
    next !== undefined &&
    next.word &&
    (sceneWordRole(next.text, narratorInput) !== null || SCENE_NP_DETERMINERS.has(next.text) || sceneIsCapitalized(next))
  );
}

/**
 * A sentence-initial word with no determiner is a name ("Mara grabs her purse") unless an
 * object follows it ("Grab my keys", "Turn around") or it stands alone before a conjunction
 * ("Nod and walk …") — then it is an imperative verb. Alone before a comma it is a name
 * ("Mara, sighing, walks …").
 */
function sceneInitialWordIsName(tokens: readonly SceneToken[], k: number, to: number): boolean {
  const next = k < to ? tokens[k + 1] : undefined;
  if (next === undefined) {
    const after = tokens[to + 1];
    return after !== undefined && !after.word;
  }
  return !SCENE_OBJECT_LEAD.has(sceneBaseWord(next.text));
}

/**
 * The subject a PREVIOUS clause (`from`..`to`) shares with a later subjectless one — its
 * leading nominal ("I grab my keys and walk …", "the bartender nods and walks …"). Null
 * when the clause itself starts with its verb ("… sighing, …", "grab my keys and …").
 */
function sceneLeadingSubject(
  tokens: readonly SceneToken[],
  from: number,
  to: number,
  firstWord: number,
  read: SceneSentenceReadContext,
): ScenePersonRole | null {
  for (let k = from; k <= to; k += 1) {
    const token = tokens[k];
    if (token === undefined) continue;
    if (sceneNameLengthAt(k, read) > 0) return "player";
    const role = sceneWordRole(token.text, read.narratorInput);
    if (role !== null) return role;
    if (SCENE_NP_DETERMINERS.has(token.text)) {
      return !read.narratorInput && sceneOfUsAfter(tokens, k + 1) ? "player" : "other";
    }
    if (SCENE_SUBJECT_SKIP_WORDS.has(sceneBaseWord(token.text)) || sceneLeadingAdverb(tokens, k, read.narratorInput)) {
      continue;
    }
    if (k === firstWord) return sceneInitialWordIsName(tokens, k, to) ? "other" : null;
    return sceneIsCapitalized(token) ? "other" : null;
  }
  return null;
}

/** "Brian and Mara walk …": a bare player reference joined by "and" to the verb's own subject. */
function sceneCoordinatedWithPlayer(
  tokens: readonly SceneToken[], ownStart: number, clauseStartAt: readonly number[], read: SceneSentenceReadContext,
): boolean {
  if (tokens[ownStart - 1]?.text !== "and") return false;
  const end = ownStart - 2;
  const start = clauseStartAt[end] ?? end + 1;
  const length = end - start + 1;
  const only = tokens[start];
  if (length <= 0 || only === undefined) return false;
  if (length === 1 && sceneWordRole(only.text, read.narratorInput) === "player") return true;
  return sceneNameLengthAt(start, read) === length;
}

/**
 * A sentence-opening participle takes its subject from the clause after the comma: "Walking
 * into the kitchen, I grab a glass" is the player's move, "…, she grabs a glass" is not.
 * Null when the verb is no participle, or that clause names no subject.
 */
export interface SceneSubjectIndex {
  readonly clauseStartAt: readonly number[];
  readonly ownBefore: readonly (ScenePersonRole | null)[];
  readonly previousLeading: readonly (ScenePersonRole | null)[];
  readonly nextPunctuation: readonly number[];
  readonly leadingAtStart: readonly (ScenePersonRole | null)[];
}

/** One prefix and one suffix pass, with each clause's leading read performed once. */
export function sceneSubjectIndex(tokens: readonly SceneToken[], firstWord: number, read: SceneSentenceReadContext): SceneSubjectIndex {
  const clauseStartAt = new Array<number>(tokens.length);
  const ownBefore = new Array<ScenePersonRole | null>(tokens.length);
  const previousLeading = new Array<ScenePersonRole | null>(tokens.length);
  const leadingAtStart = new Array<ScenePersonRole | null>(tokens.length + 1).fill(null);
  let start = 0;
  let own: ScenePersonRole | null = null;
  let previous: ScenePersonRole | null = null;
  for (let k = 0; k <= tokens.length; k += 1) {
    const token = tokens[k];
    if (token === undefined || sceneIsBoundary(token)) {
      if (k > start) {
        const leading = sceneLeadingSubject(tokens, start, k - 1, firstWord, read);
        leadingAtStart[start] = leading;
        if (leading !== null) previous = leading;
      }
      if (token !== undefined) {
        clauseStartAt[k] = k + 1;
        ownBefore[k] = null;
        previousLeading[k] = previous;
      }
      start = k + 1;
      own = null;
      continue;
    }
    clauseStartAt[k] = start;
    ownBefore[k] = own;
    previousLeading[k] = previous;
    own = sceneSubjectAtToken(tokens, start, k, firstWord, read) ?? own;
  }
  const nextPunctuation = new Array<number>(tokens.length).fill(-1);
  let punctuation = -1;
  for (let k = tokens.length - 1; k >= 0; k -= 1) {
    nextPunctuation[k] = punctuation;
    if (tokens[k]?.word === false) punctuation = k;
  }
  return { clauseStartAt, ownBefore, previousLeading, nextPunctuation, leadingAtStart };
}

/**
 * Is the player the subject of the verb at `v`? Its own clause's subject when it has one;
 * otherwise the subject shared from the nearest earlier clause that names one; otherwise —
 * nothing precedes the verb in its sentence — the subject after an opening participle, else
 * an imperative or subject-dropped beat: the player's own in player input (never in
 * storyteller input, which is not the player's POV).
 */
export function sceneSubjectIsPlayer(tokens: readonly SceneToken[], v: number, index: SceneSubjectIndex, read: SceneSentenceReadContext): boolean {
  const ownStart = index.clauseStartAt[v] ?? v;
  const own = index.ownBefore[v] ?? null;
  if (own === "player") return true;
  if (own === "other") return sceneCoordinatedWithPlayer(tokens, ownStart, index.clauseStartAt, read);
  const previous = index.previousLeading[v] ?? null;
  if (previous !== null) return previous === "player";
  const comma = index.nextPunctuation[v] ?? -1;
  const participle = (tokens[v]?.text ?? "").endsWith("ing") && comma >= 0
    ? index.leadingAtStart[comma + 1] ?? null
    : null;
  if (participle !== null) return participle === "player";
  return !read.narratorInput;
}

/** The verb's direct object is the player ("she leads ME", "leads BRIAN", "leads the two of US"). */
export function sceneObjectIsPlayer(tokens: readonly SceneToken[], at: number, read: SceneSentenceReadContext): boolean {
  const token = tokens[at];
  if (token === undefined || !token.word) return false;
  if (sceneNameLengthAt(at, read) > 0) return true;
  if (sceneWordRole(token.text, read.narratorInput) === "player") return true;
  return !read.narratorInput && SCENE_NP_DETERMINERS.has(token.text) && sceneOfUsAfter(tokens, at + 1);
}
