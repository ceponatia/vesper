import {
  imageAppearanceIndefiniteArticle,
  imageAppearancePhrase,
  imageAppearancePhraseGroupNoun,
  imageAppearancePhraseGroupTakesArticle,
  type ImageAppearancePhraseGroup,
} from "./appearance-phrase";
import { describe, listWords } from "./dialect-qwen-prose";
import type { ImagePositiveClaim } from "./positive-claims";

/** A sentence-cased label/value descriptor can be placed mid-sentence. */
export function lowerLead(text: string): string {
  const first = text[0];
  const second = text[1];
  if (first === undefined || first !== first.toUpperCase()) return text;
  if (second !== undefined && second === second.toUpperCase() && second !== second.toLowerCase()) return text;
  return `${first.toLowerCase()}${text.slice(1)}`;
}

/**
 * The order one sentence about a body states its features in (#547).
 *
 * Whole-figure first, then the head from the outside in — the order a person is
 * taken in, and the order the issue's acceptance sentence is written in. Stated
 * rather than derived from claim order, because claim order is the projection's
 * (alphabetical by attribute id, then priority) and would put an eye colour
 * before a build for no reason a reader could see.
 *
 * `other` is deliberately absent: it has no group noun, so its members have no
 * shared clause to join and are listed standalone ({@link composeAppearance}).
 */
const APPEARANCE_CLAUSE_ORDER = [
  "build",
  "hair",
  "face",
  "skin",
  "eyes",
  "shoulders",
] as const satisfies readonly ImageAppearancePhraseGroup[];

/** One fragment, and where the registry placed it among its group's pieces. */
interface AppearancePiece {
  readonly fragment: string;
  readonly order: number;
}

/** One group's pieces, kept apart by the role each plays in its clause. */
interface AppearanceGroupPieces {
  readonly adjectives: AppearancePiece[];
  readonly withs: AppearancePiece[];
  readonly trailers: AppearancePiece[];
}

/**
 * One role's fragments in the order the clause states them.
 *
 * Ascending by the position the registry declared, ties keeping the order the
 * claims arrived in — `Array.prototype.sort` is stable, so an undeclared
 * position falls back to the projection's own order rather than to an arbitrary
 * one. The positions are the registry's because they are a property of the
 * WORDS: "healthy dark-brown hair" and "a slim, lightly toned build" are the
 * English orders, and nothing about a claim says so.
 */
function orderedFragments(pieces: readonly AppearancePiece[]): string[] {
  return [...pieces].sort((left, right) => left.order - right.order).map((piece) => piece.fragment);
}

/**
 * One feature group as a clause: `[article ]<adjectives> <noun> <trailers> with
 * <with-phrases>`.
 *
 * The adjective join is the group's, and it is grammar rather than taste. A
 * build's adjectives are COORDINATE — "slim" and "lightly toned" each modify the
 * build independently, and English separates those with commas ("a slim, lightly
 * toned build"). Hair, skin and eye adjectives are CUMULATIVE: each modifies the
 * phrase to its right, so they stack unpunctuated ("healthy dark-brown hair"),
 * and a comma there would read as a list of two different heads of hair.
 *
 * A group with `with`-phrases and no noun-bearing piece states them alone: "a
 * build with slender arms" says nothing the arms did not, and the article would
 * be asserting a build nobody described.
 *
 * Within each role the pieces are the registry's own order
 * ({@link orderedFragments}), not the claim order: English puts a colour against
 * its noun and a length after an arrangement, and the projection's alphabetical
 * claim order knows neither.
 */
function appearanceClause(group: ImageAppearancePhraseGroup, pieces: AppearanceGroupPieces, refineHair: boolean): string {
  const noun = imageAppearancePhraseGroupNoun(group);
  if (noun === null) return "";
  const adjectives = orderedFragments(pieces.adjectives);
  let trailers = orderedFragments(pieces.trailers);
  if (refineHair && group === "hair") {
    // A selected specific style may absorb the generic form ("in a
    // ponytail" + "in a high ponytail"). Different styles are never merged.
    const refined = new Set(trailers.flatMap((part) => {
      const style = /^in a (?:[a-z]+ )+(ponytail|braid|bun)$/u.exec(part)?.[1];
      return style === undefined ? [] : [`in a ${style}`];
    }));
    trailers = trailers.filter((part) => !refined.has(part));
  }
  const withs = orderedFragments(pieces.withs);
  if (adjectives.length === 0 && trailers.length === 0) return listWords(withs);
  const join = group === "build" || group === "face" ? ", " : " ";
  const stem = adjectives.length === 0 ? noun : `${adjectives.join(join)} ${noun}`;
  const headed = imageAppearancePhraseGroupTakesArticle(group)
    ? `${imageAppearanceIndefiniteArticle(stem)} ${stem}`
    : stem;
  const body = [headed, ...trailers].join(" ");
  return withs.length === 0 ? body : `${body} with ${listWords(withs)}`;
}

/**
 * The clause list — an Oxford comma wherever a bare "and" would be read as part
 * of the clause before it.
 *
 * A clause may carry conjunctions of its own ("a slim build with slender arms
 * and a subtle waist"), and joining two of those with nothing but "and" hands
 * the reader "slender arms and dark-brown hair" as one list of things the build
 * has. The serial comma is what closes the first clause before the next one
 * opens. Two clauses that contain no conjunction take the ordinary "and",
 * because a comma there would be punctuation with nothing to disambiguate.
 */
export function appearanceList(parts: readonly string[]): string {
  const clean = parts.filter((part) => part.length > 0);
  if (clean.length <= 1) return clean[0] ?? "";
  const conjoined = clean.some((part) => /\s(?:and|with)\s/u.test(part));
  if (clean.length === 2 && !conjoined) return `${clean[0]} and ${clean[1]}`;
  return `${clean.slice(0, -1).join(", ")}, and ${clean[clean.length - 1]}`;
}

/**
 * Several appearance claims as ONE description of a person (#547).
 *
 * The registry hands each fact over already taken apart — which feature group it
 * belongs to, what grammatical role its piece plays, and the piece itself
 * ({@link imageAppearancePhrase}) — and this is the grammar half: bucket by
 * group and role, order each bucket by the position the registry declared, write
 * each group's clause, and list the clauses. No attribute id is read and no
 * wording is invented; a fragment that reaches a prompt was authored beside the
 * values it words.
 *
 * A claim whose value carries NO phrase keeps exactly what it compiled before:
 * its own descriptor, lower-led into the list ("gender: female"). That is the
 * honest answer for an attribute the registry gives no prose form, and it is
 * also what every non-registry projection sends, so the fallback is the ordinary
 * path rather than an error case.
 */
export function composeAppearance(claims: readonly ImagePositiveClaim[], refineHair = false): string {
  const buckets = new Map<ImageAppearancePhraseGroup, AppearanceGroupPieces>();
  const standalone: string[] = [];
  for (const claim of claims) {
    const phrased = imageAppearancePhrase(claim.value);
    // `other` names a fact no group noun covers — a stature, a personal style —
    // so it is stated as the noun phrase the registry wrote for it.
    if (phrased === null || phrased.phrase.group === "other") {
      const text = refineHair && phrased !== null ? phrased.phrase.fragment : lowerLead(describe(claim.value));
      if (text.length > 0) standalone.push(text);
      continue;
    }
    const group = phrased.phrase.group;
    const pieces = buckets.get(group) ?? { adjectives: [], withs: [], trailers: [] };
    // An undeclared position is 0, which is what keeps claim order the answer
    // wherever the registry expressed no preference.
    const piece: AppearancePiece = { fragment: phrased.phrase.fragment, order: phrased.phrase.order ?? 0 };
    if (phrased.phrase.role === "adjective") pieces.adjectives.push(piece);
    else if (phrased.phrase.role === "with") pieces.withs.push(piece);
    else pieces.trailers.push(piece);
    buckets.set(group, pieces);
  }
  const clauses = APPEARANCE_CLAUSE_ORDER.map((group) => {
    const pieces = buckets.get(group);
    return pieces === undefined ? "" : appearanceClause(group, pieces, refineHair);
  });
  return appearanceList([...clauses, ...standalone]);
}
