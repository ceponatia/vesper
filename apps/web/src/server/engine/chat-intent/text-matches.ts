/* Shared regex span and literal-name helpers for one-turn intent reads. */

export interface IndexedRegexMatch {
  readonly index: number;
  readonly end: number;
  readonly text: string;
}

export function indexedMatches(text: string, pattern: RegExp): readonly IndexedRegexMatch[] {
  const flags = pattern.flags.includes("g") ? pattern.flags : `${pattern.flags}g`;
  const matcher = new RegExp(pattern.source, flags);
  const matches: IndexedRegexMatch[] = [];
  for (const match of text.matchAll(matcher)) {
    if (match.index === undefined || !match[0]) continue;
    matches.push({ index: match.index, end: match.index + match[0].length, text: match[0] });
  }
  return matches;
}

export function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}
