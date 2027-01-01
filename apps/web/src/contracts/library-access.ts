import { z } from "zod";

/** Library publishing vocabulary, distinct from in-world visibility. */
export const libraryVisibilitySchema = z.enum(["private", "public"]);

/** Discovery, not row-mutation authorization. */
export const libraryScopeSchema = z.enum(["all", "public", "owned"]);
export type LibraryScope = z.infer<typeof libraryScopeSchema>;

const libraryScopeParamSchema = libraryScopeSchema.catch("owned");

/** Invalid or absent browse query scope never widens the search. */
export function parseLibraryScopeParam(value: string | null): LibraryScope {
  return libraryScopeParamSchema.parse(value);
}
