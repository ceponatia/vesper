import { z } from "zod";

import { diagnosticSchema, type PortraitVariantKind } from "@/contracts";
import type { LibraryScope } from "@/contracts/library-access";
import type { CharacterSheetScope } from "@/lib/character-scopes";
import { apiDelete, apiGet, apiPatch, apiPost, apiPut, withQuery } from "./http";
import { type AuthoredEdgeRecord, libraryRelationshipsSchema } from "./chat-schemas";
import { avatarReplayMapSchema, imageRecordSchema } from "./images";
import {
  characterDetailSchema,
  characterDraftSchema,
  characterSaveSchema,
  characterSummarySchema,
  forgeResponseSchema,
  personaDetailSchema,
  personaSummarySchema,
  portraitAcceptanceResponseSchema,
  type CharacterDraft,
  type CharacterForgeSection,
  portraitReviewSchema,
} from "./library-schemas/people";
import {
  batchQueuedSchema,
  entityImageSchema,
  itemDetailSchema,
  itemDraftProposalSchema,
  itemImageSchema,
  itemImageStartedSchema,
  itemReferenceImageSchema,
  itemSummarySchema,
  locationDetailSchema,
  locationSummarySchema,
  socialCardDetailSchema,
  socialCardSummarySchema,
} from "./library-schemas/catalog";
import { arrayOf, createdRefSchema, detailOf, idSchema, listOf, nameSchema, textOr, visibilitySchema } from "./shared";

export { createdRefSchema, detailOf, visibilitySchema };
export type { Ambient, CreatedRef, Visibility } from "./shared";
export {
  type CharacterPortraitAcceptance,
  characterSummarySchema,
  type CharacterSummary,
  characterDetailSchema,
  type CharacterDetail,
  characterSaveSchema,
  characterSaveConflictSchema,
  type CharacterSaveResult,
  personaSummarySchema,
  type PersonaSummary,
  personaDetailSchema,
  type PersonaDetail,
  characterForgeSections,
  type CharacterForgeSection,
  characterDraftSchema,
  type CharacterDraft,
  emptyCharacterDraft,
  portraitReviewSchema,
  type PortraitReview,
} from "./library-schemas/people";
export { characterSheetScopes, type CharacterSheetScope } from "./library-schemas/people";
export {
  locationSummarySchema,
  type LocationSummary,
  locationConnectionSchema,
  type LocationConnection,
  locationDetailSchema,
  type LocationDetail,
  type ItemDefinitionParts,
  itemSummarySchema,
  type ItemSummary,
  itemDetailSchema,
  type ItemDetail,
  socialCardSummarySchema,
  type SocialCardSummary,
  socialCardDetailSchema,
  type SocialCardDetail,
  itemDraftProposalSchema,
  type ItemDraftProposal,
} from "./library-schemas/catalog";

// Type alias (not interface) so it satisfies withQuery's index signature.
export type ListParams = {
  q?: string;
  /** Comma-separated tags are ANDed server-side. */
  tag?: string;
  kind?: string;
  /** Items-only facet filters + sort. */
  category?: string;
  subtype?: string;
  layer?: string;
  wearer?: string;
  color?: string;
  sort?: "updated" | "name";
  /** Cross-account visibility scope: all | public | owned (auth.md). */
  scope?: LibraryScope;
};

export const charactersApi = {
  list: (params: ListParams = {}) =>
    apiGet(
      listOf(characterSummarySchema, "characters"),
      withQuery("/api/characters", params),
    ),
  get: (id: string) =>
    apiGet(
      detailOf(characterDetailSchema, "character"),
      `/api/characters/${id}`,
    ),
  create: (body: unknown) => apiPost(createdRefSchema, "/api/characters", body),
  createBlankWithPrefill: (name: string) =>
    apiPost(createdRefSchema, "/api/characters?prefill=female-human", { name }),
  /**
   * The saved profile comes BACK because the save can add to it: `suggestedItems`
   * in the body are materialized into library items server-side and their ids
   * appended to the default outfit preset, so the editor adopts the returned
   * profile rather than guessing the new ids.
   */
  update: (id: string, body: unknown) =>
    apiPatch(characterSaveSchema, `/api/characters/${id}`, body),
  publish: (id: string, expectedAuthoringRevision: number) =>
    apiPost(z.unknown(), `/api/characters/${id}/publish`, { expectedAuthoringRevision }),
  remove: (id: string) => apiDelete(`/api/characters/${id}`),
  /** Clone a public (or own) character into your library as an owned, private copy. */
  clone: (id: string) =>
    apiPost(createdRefSchema, `/api/characters/${id}/clone`, {}),
  forge: (body: {
    prompt?: string;
    mode?: "create" | "fill" | "redraft";
    section?: CharacterForgeSection;
    scope?: CharacterSheetScope;
    draft?: CharacterDraft;
  }) =>
    apiPost(
      forgeResponseSchema(characterDraftSchema),
      "/api/characters/forge",
      body,
    ),
  /** Library-default relationship edges FROM this character (the Relationships tab). */
  relationships: (id: string) =>
    apiGet(libraryRelationshipsSchema, `/api/characters/${id}/relationships`),
  /** Replace-set save of the character's outgoing default edges. */
  saveRelationships: (
    id: string,
    baseRevision: number,
    edges: { toCharacterId: string; record: AuthoredEdgeRecord }[],
  ) => apiPut(libraryRelationshipsSchema, `/api/characters/${id}/relationships`, { baseRevision, edges }),
  /**
   * Vision pass over the canonical avatar → unset appearance attributes filled
   * on the draft, plus the review-dialog data: disagreements as current →
   * proposed and the list of auto-filled blanks.
   */
  attributesFromPortrait: (id: string, source: { authoringRevision: number; imageId: string }) =>
    apiPost(
      z.object({
        draft: characterDraftSchema,
        diagnostics: arrayOf(diagnosticSchema),
        portrait: portraitReviewSchema,
        source: z.object({ authoringRevision: z.number().int().positive(), imageId: idSchema, imageContentHash: z.string() }),
      }),
      `/api/characters/${id}/attributes/from-portrait`,
      source,
    ),
  /**
   * `candidates` requests best-of-two portrait candidates (issue #248) — the
   * player ceiling; the server clamps anything else to one. `retry` states
   * explicit retry semantics for a regeneration; absent for a first-ever
   * generation. Reuse a source's exact settings with `retry: { mode:
   * "same_composition", sourceImageId }` (refused beside `candidates: 2` — a
   * replay is one render by definition), or ask for a fresh, differently
   * seeded attempt with `retry: { mode: "new_variation", sourceImageId? }`.
   */
  generateAvatar: (
    id: string,
    body: {
      authoringRevision?: number;
      modelId?: string;
      candidates?: 1 | 2;
      retry?:
        | { mode: "new_variation"; sourceImageId?: string }
        | { mode: "same_composition"; sourceImageId: string };
      /**
       * The caller's own completion-tracking token (`crypto.randomUUID()`
       * in the studio), stamped on every row this request reserves — codex
       * review round 2, threads 3–4: judging completion from a client-side
       * snapshot of what existed before the request undercounts when the
       * portraits list has not loaded yet, and drops the OLD request's rows
       * out from under it once a new one starts.
       */
      requestId?: string;
    } = {},
  ) =>
    apiPost(
      // The queuing job's id, for a caller that judges the request's own
      // completion rather than the character's canonical pointer (the
      // portrait studio, best-of-two — codex review round 1, finding A).
      z.object({ jobId: idSchema.catch(""), requestId: idSchema.optional().catch(undefined) }).catch({ jobId: "" }),
      `/api/characters/${id}/avatar`,
      body,
    ),
  uploadAvatar: (id: string, image: string) =>
    apiPost(
      z.object({ avatarImageId: idSchema }),
      `/api/characters/${id}/avatar/upload`,
      { image },
    ),
  /**
   * The studio list (avatar + variants, newest first) plus whether a portrait
   * job is live server-side (`rendering` — true through the pre-reserve reads
   * BEFORE the pending row exists, so the studio doesn't go blind there).
   *
   * `modelId` is the studio's current profile-picker selection — the same
   * stored-pick value `generateAvatar` sends — so the per-row same-composition
   * hint (`replay`) is judged against what a retry right now would actually
   * resolve to rather than always the task default (codex review round 1,
   * finding B). Omitted, the server falls back to the task default.
   */
  portraits: (id: string, options: { modelId?: string } = {}) =>
    apiGet(
      z
        .object({
          portraits: arrayOf(imageRecordSchema),
          rendering: z.boolean().catch(false),
          /** The cheap per-row same-composition hint (issue #248) — keyed by image id. */
          replay: avatarReplayMapSchema,
        })
        .catch({ portraits: [], rendering: false, replay: {} }),
      withQuery(`/api/characters/${id}/portraits`, { modelId: options.modelId }),
    ),
  createPortrait: (
    id: string,
    body: { kind: PortraitVariantKind; instruction: string; modelId?: string },
  ) => apiPost(z.unknown(), `/api/characters/${id}/portraits`, body),
  promotePortrait: (id: string, imageId: string) =>
    apiPost(
      z.unknown(),
      `/api/characters/${id}/portraits/${imageId}/promote`,
      {},
    ),
  deletePortrait: (id: string, imageId: string) =>
    apiDelete(`/api/characters/${id}/portraits/${imageId}`),
  /**
   * Accept the portrait on screen as this character's identity source. The image
   * id travels in the body so a stale studio cannot accept a portrait its owner
   * never looked at: the server answers 409 `portrait_changed` instead, and the
   * caller refetches the character.
   */
  acceptPortrait: (id: string, imageId: string) =>
    apiPost(
      portraitAcceptanceResponseSchema,
  type CharacterDraft,
  type CharacterForgeSection,
      `/api/characters/${id}/portrait/accept`,
      { imageId },
    ),
  /** Withdraw acceptance — deletes no image and no crop; the character simply has no identity source. */
  clearPortraitAcceptance: (id: string) =>
    apiDelete(`/api/characters/${id}/portrait/accept`),
};

export const locationsApi = {
  list: (params: ListParams = {}) =>
    apiGet(
      listOf(locationSummarySchema, "locations"),
      withQuery("/api/locations", params),
    ),
  get: (id: string) =>
    apiGet(detailOf(locationDetailSchema, "location"), `/api/locations/${id}`),
  create: (body: unknown) => apiPost(createdRefSchema, "/api/locations", body),
  update: (id: string, body: unknown) =>
    apiPatch(z.unknown(), `/api/locations/${id}`, body),
  remove: (id: string) => apiDelete(`/api/locations/${id}`),
  /** Clone a public (or own) location into your library as an owned, private copy. */
  clone: (id: string) =>
    apiPost(createdRefSchema, `/api/locations/${id}/clone`, {}),
  image: (id: string) =>
    apiGet(entityImageSchema, `/api/locations/${id}/image`),
  generateImage: (id: string) =>
    apiPost(z.unknown(), `/api/locations/${id}/image`, {}),
  generateMissingImages: (ids?: readonly string[]) =>
    apiPost(batchQueuedSchema, "/api/locations/images", ids ? { ids } : {}),
};

export const itemsApi = {
  list: (params: ListParams = {}) =>
    apiGet(listOf(itemSummarySchema, "items"), withQuery("/api/items", params)),
  /** Resolve specific items by id (e.g. a character's defaultOutfit), bypassing the list cap. */
  listByIds: (ids: readonly string[]) =>
    apiGet(
      listOf(itemSummarySchema, "items"),
      withQuery("/api/items", { ids: [...ids].join(",") }),
    ),
  get: (id: string) =>
    apiGet(detailOf(itemDetailSchema, "item"), `/api/items/${id}`),
  create: (body: unknown) => apiPost(createdRefSchema, "/api/items", body),
  update: (id: string, body: unknown) =>
    apiPatch(z.unknown(), `/api/items/${id}`, body),
  remove: (id: string) => apiDelete(`/api/items/${id}`),
  /** Clone a public (or own) item into your library as an owned, private copy. */
  clone: (id: string) =>
    apiPost(createdRefSchema, `/api/items/${id}/clone`, {}),
  image: (id: string, jobId?: string) =>
    apiGet(itemImageSchema, withQuery(`/api/items/${id}/image`, jobId ? { jobId } : {})),
  generateImage: (id: string, expectedReferenceImageId: string | null) =>
    apiPost(itemImageStartedSchema, `/api/items/${id}/image`, { expectedReferenceImageId }),
  uploadImageReference: (id: string, body: { dataUrl: string; expectedImageId: string | null }) =>
    apiPost(itemReferenceImageSchema, `/api/items/${id}/image/reference`, body),
  publishImageReference: (id: string, body: { expectedReferenceImageId: string; expectedItemImageId: string | null }) =>
    apiPatch(z.object({ imageId: idSchema }), `/api/items/${id}/image/reference`, body),
  removeImageReference: (id: string, imageId: string) =>
    apiDelete(withQuery(`/api/items/${id}/image/reference`, { imageId })),
  generateMissingImages: (ids?: readonly string[]) =>
    apiPost(batchQueuedSchema, "/api/items/images", ids ? { ids } : {}),
  /** Backfill missing facet fields (category/wearer/color/…) on the given items. */
  classifyMissing: (ids?: readonly string[]) =>
    apiPost(batchQueuedSchema, "/api/items/classify", ids ? { ids } : {}),
  /** ✦ Draft the structured record from name+description (stateless; fill-merged client-side). */
  draft: (body: {
    kind: "clothing" | "object" | "container";
    name: string;
    description: string;
  }) =>
    apiPost(
      z.object({ draft: itemDraftProposalSchema }),
      "/api/items/draft",
      body,
    ),
  /** Where the item is referenced (delete-dialog in-use warning — slice 6). */
  usage: (id: string) =>
    apiGet(
      z.object({
        wornBy: z.array(z.object({ id: idSchema, name: nameSchema })).catch([]),
      }),
      `/api/items/${id}/usage`,
    ),
};

export const socialCardsApi = {
  /** `scope` (all|public|owned) drives the discovery gallery; owner-scoped until step 6 wires it. */
  list: (params: ListParams = {}) =>
    apiGet(
      listOf(socialCardSummarySchema, "socialCards"),
      withQuery("/api/social-cards", params),
    ),
  get: (id: string) =>
    apiGet(
      detailOf(socialCardDetailSchema, "socialCard"),
      `/api/social-cards/${id}`,
    ),
  create: (body: unknown) =>
    apiPost(createdRefSchema, "/api/social-cards", body),
  update: (id: string, body: unknown) =>
    apiPatch(z.unknown(), `/api/social-cards/${id}`, body),
  remove: (id: string) => apiDelete(`/api/social-cards/${id}`),
  /** Clone a public (or own) card into your library as an owned, private copy. */
  clone: (id: string) =>
    apiPost(createdRefSchema, `/api/social-cards/${id}/clone`, {}),
};

/**
 * Personas — the player as a library entity. No `clone` and
 * no `scope`: a persona is *you*, so there is no public tier to browse or copy from.
 */
export const personasApi = {
  list: (params: ListParams = {}) =>
    apiGet(
      listOf(personaSummarySchema, "personas"),
      withQuery("/api/personas", params),
    ),
  get: (id: string) =>
    apiGet(detailOf(personaDetailSchema, "persona"), `/api/personas/${id}`),
  create: (body: unknown) => apiPost(createdRefSchema, "/api/personas", body),
  update: (id: string, body: unknown) =>
    apiPatch(z.unknown(), `/api/personas/${id}`, body),
  remove: (id: string) => apiDelete(`/api/personas/${id}`),
};
