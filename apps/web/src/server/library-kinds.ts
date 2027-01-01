/**
 * Library table and public-read capabilities. Membership in the shareable
 * set permits the explicitly public browse, preview, and clone-source paths;
 * it is never authorization to change another owner's row.
 */
const SHAREABLE_TABLES = Object.freeze({
  character: "characters",
  location: "locations",
  item: "items",
  social_card: "social_cards",
} as const);

export const LIBRARY_TABLE_NAMES = Object.freeze({
  ...SHAREABLE_TABLES,
  persona: "personas",
} as const);

export type LibraryKind = keyof typeof LIBRARY_TABLE_NAMES;
export type ShareableKind = keyof typeof SHAREABLE_TABLES;
export type OwnerOnlyLibraryKind = Exclude<LibraryKind, ShareableKind>;

export function isShareableLibraryKind(kind: string): kind is ShareableKind {
  return Object.hasOwn(SHAREABLE_TABLES, kind);
}
