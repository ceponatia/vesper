import { and, desc, eq } from "drizzle-orm";
import { characterAppearanceBlurbs, characters, db } from "@/server/db";

/** The newest Publish chooses the artifact. Owner and visibility are independent. */
export async function readCharacterAppearanceState(ownerId: string, characterId: string) {
  const [row] = await db().select({
    fingerprint: characterAppearanceBlurbs.fingerprint,
    blurb: characterAppearanceBlurbs.blurb,
    status: characterAppearanceBlurbs.status,
    failure: characterAppearanceBlurbs.failure,
  }).from(characterAppearanceBlurbs)
    .innerJoin(characters, eq(characters.id, characterAppearanceBlurbs.characterId))
    .where(and(eq(characters.id, characterId), eq(characters.ownerId, ownerId)))
    .orderBy(desc(characterAppearanceBlurbs.publishedAt), desc(characterAppearanceBlurbs.authoringRevision))
    .limit(1);
  return row ?? null;
}
