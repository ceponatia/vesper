import { z } from "zod";
import { portraitExtractionEvidenceSchema } from "@/lib/portrait-extraction";
import {
  type CharacterPortraitAcceptance,
  characterPortraitAcceptanceSchema,
  characterProfileSchema,
  diagnosticSchema,
  emptyCharacterPortraitAcceptance,
  emptyCharacterProfile,
  emptyPersonaProfile,
  itemDefinitionSchema,
  personaProfileSchema,
} from "@/contracts";
import { arrayOf, idSchema, nameSchema, optionalId, optionalText, tagsSchema, textOr, visibilitySchema } from "../shared";

export const characterSummarySchema = z.object({
  id: idSchema,
  name: nameSchema,
  tags: tagsSchema,
  avatarImageId: optionalId,
  updatedAt: optionalText,
  /** Facet columns for the library browse. */
  speciesId: optionalText,
  gender: optionalText,
});
export type CharacterSummary = z.infer<typeof characterSummarySchema>;

export const characterDetailSchema = characterSummarySchema.extend({
  profile: characterProfileSchema.catch(() => emptyCharacterProfile()),
  /** Saved character-content revision; portrait/publication writes do not move it. */
  authoringRevision: z.number().int().positive().catch(1),
  visibility: visibilitySchema,
  /** The owner's last character-chat narrator pick (a NARRATIVE_MODELS id); empty ⇒ the chat default. */
  chatModel: textOr(""),
  /** Viewer owns it — false renders the read-only preview + duplicate CTA (item/location pattern). */
  mine: z.boolean().catch(true),
  /**
   * Which portrait is this character's identity source, and whether the one on
   * screen is it. Owner-only on the wire — a public preview carries no
   * acceptance at all, which degrades here to "nothing accepted" rather than
   * failing the read, because no foreign viewer surface asks about it.
   */
  acceptance: characterPortraitAcceptanceSchema.catch(() =>
    emptyCharacterPortraitAcceptance(),
  ),
});
export type CharacterDetail = z.infer<typeof characterDetailSchema>;

/** `{ acceptance }` — portrait selection never starts paid reference renders. */
export const portraitAcceptanceResponseSchema = z.object({
  acceptance: characterPortraitAcceptanceSchema,
});

export type { CharacterPortraitAcceptance };

/**
 * `PATCH /api/characters/:id` — the saved row's profile plus the save's own
 * diagnostics (materializing a forge outfit suggestion reports reuse/degradation).
 * Resilient throughout: a visibility-only toggle reads the same envelope.
 */
export const characterSaveSchema = z.object({
  character: characterDetailSchema,
  diagnostics: arrayOf(diagnosticSchema),
  materializedSuggestions: arrayOf(z.object({ index: z.number().int().nonnegative(), itemId: z.string() })),
});
/** The conflict response carries the current owned row for three-way recovery. */
export const characterSaveConflictSchema = z.object({
  error: z.object({ code: z.literal("character_conflict"), message: z.string() }),
  character: characterDetailSchema,
});
export type CharacterSaveResult = z.infer<typeof characterSaveSchema>;

/**
 * A persona library card. `title` is the per-owner-unique
 * label the card shows and the owner searches by; `name` is the in-fiction name a
 * character addresses — which is why the two are separate and why `name` may repeat.
 */
export const personaSummarySchema = z.object({
  id: idSchema,
  title: nameSchema,
  name: nameSchema,
  tags: tagsSchema,
  avatarImageId: optionalId,
  updatedAt: optionalText,
});
export type PersonaSummary = z.infer<typeof personaSummarySchema>;

export const personaDetailSchema = personaSummarySchema.extend({
  profile: personaProfileSchema.catch(() => emptyPersonaProfile()),
});
export type PersonaDetail = z.infer<typeof personaDetailSchema>;

export const characterForgeSections = [
  "profile",
  "attributes",
  "outfit",
] as const;
export type CharacterForgeSection = (typeof characterForgeSections)[number];

// Per-tab Re-draft scopes; single source in lib.
export {
  characterSheetScopes,
  type CharacterSheetScope,
} from "@/lib/character-scopes";

export const characterDraftSchema = z.object({
  name: textOr(""),
  profile: characterProfileSchema.catch(() => emptyCharacterProfile()),
  tags: tagsSchema,
  suggestedItems: arrayOf(itemDefinitionSchema),
});
export type CharacterDraft = z.infer<typeof characterDraftSchema>;

export function emptyCharacterDraft(): CharacterDraft {
  return characterDraftSchema.parse({});
}

/** Evidence-bearing portrait review payload. */
export const portraitReviewSchema = portraitExtractionEvidenceSchema;
export type PortraitReview = z.infer<typeof portraitReviewSchema>;

/** Forge endpoints may return the draft bare or wrapped with diagnostics. */
export function forgeResponseSchema<T>(draft: z.ZodType<T>) {
  return z.preprocess(
    (raw) => {
      if (raw && typeof raw === "object" && "draft" in (raw as object))
        return raw;
      return { draft: raw };
    },
    z.object({ draft, diagnostics: arrayOf(diagnosticSchema) }),
  );
}
