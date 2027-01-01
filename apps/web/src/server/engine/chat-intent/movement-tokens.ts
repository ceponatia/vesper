/* Shared token and clause grammar for the movement subject and destination reads. */

import { normalizeChatEvidenceText } from "@/lib/chat-input-evidence";

export function sceneWordSet(words: string): ReadonlySet<string> {
  return new Set(words.split(/\s+/u).filter(Boolean));
}

/** Movement verb forms that can carry a destination ("head to the kitchen", "follow her outside"). */
export const SCENE_MOVE_VERBS = sceneWordSet(`
  go goes going went head heads heading headed walk walks walking walked
  move moves moving moved follow follows following followed lead leads leading led
  step steps stepping stepped slip slips slipping slipped wander wanders wandering wandered
  retreat retreats retreating retreated come comes coming came drive drives driving drove
  run runs running ran take takes taking took bring brings bringing brought
  carry carries carrying carried
`);

/** Clause boundaries (with clause punctuation): no read crosses one forward. */
const SCENE_CLAUSE_CONJUNCTIONS = sceneWordSet(`
  and but or nor yet so then while whereas as when once because since though although where
  if unless until till before after
`);
export const SCENE_PERSONAL_PRONOUNS = sceneWordSet(`
  i me we us you he him she her it they them someone somebody everyone everybody anyone anybody
`);

/** Words that open a third-party noun phrase ("the bartender", "my friend", "both of us"). */
export const SCENE_NP_DETERMINERS = sceneWordSet(`
  the a an this that these those my your his her their our its some every each another both all no
`);
/** Adverbs, interjections, auxiliaries, and the infinitive marker a subject read reads past. */
export const SCENE_SUBJECT_SKIP_WORDS = sceneWordSet(`
  to now soon later just also still even too again together already instead anyway first finally all both
  okay ok alright well yes yeah sure fine hey oh um uh please
  am is are was were be been do does did will shall can must
`);

/** Function words that end a destination noun phrase ("the window to look out" → `window`). */
export const SCENE_NP_STOP = sceneWordSet(`
  to into onto toward towards in on at by near beside behind with for from of off under over across
  along through past around against inside outside above below beneath underneath between among beyond
  like without within upon via during except alongside throughout amid
  i me my mine you your yours he him his she her hers it its we us our ours they them their theirs
  myself yourself himself herself itself ourselves themselves
  the a an this that these those some any each every
  up down out away together again now there here too just also still very already instead anyway alone
  which who whom whose what how why
  is are was were am be been being has have had will would can could should shall may might must do does did
`);

export interface SceneToken {
  /** Lowercased. */
  readonly text: string;
  /** As written: capitalization is the one name signal a pure read has. */
  readonly raw: string;
  /** Character offset in the sentence. */
  readonly index: number;
  /** False for clause punctuation (`,` `;` `:` parentheses, dashes). */
  readonly word: boolean;
}

const SCENE_TOKEN_RE = /[\p{L}\p{N}]+(?:['-][\p{L}\p{N}]+)*|[,;:()\u2013\u2014]|(?<=\s)-(?=\s)/gu;

export function sceneTokens(text: string): SceneToken[] {
  const tokens: SceneToken[] = [];
  for (const match of normalizeChatEvidenceText(text).matchAll(SCENE_TOKEN_RE)) {
    if (match.index === undefined || !match[0]) continue;
    const raw = match[0];
    tokens.push({ text: raw.toLowerCase(), raw, index: match.index, word: /^[\p{L}\p{N}]/u.test(raw) });
  }
  return tokens;
}

export function sceneIsBoundary(token: SceneToken): boolean {
  return !token.word || SCENE_CLAUSE_CONJUNCTIONS.has(token.text);
}

export function sceneIsCapitalized(token: SceneToken): boolean {
  return /^\p{Lu}/u.test(token.raw);
}

/** "we're" → "we", "i'll" → "i"; "let's" stays itself. */
export function sceneBaseWord(text: string): string {
  return text === "let's" ? text : text.replace(/'(?:s|re|ll|m|d|ve)$/u, "");
}

export function sceneIsFunctionWord(word: string): boolean {
  return (
    SCENE_PERSONAL_PRONOUNS.has(word) ||
    SCENE_NP_DETERMINERS.has(word) ||
    SCENE_NP_STOP.has(word) ||
    SCENE_CLAUSE_CONJUNCTIONS.has(word) ||
    SCENE_SUBJECT_SKIP_WORDS.has(word) ||
    SCENE_MOVE_VERBS.has(word)
  );
}
