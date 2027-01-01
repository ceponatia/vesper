import { clothingSubtypesForCategory, itemKindSchema, type SocialReactionCardExtras } from "@/contracts";
import type { LibraryScope as Scope } from "@/contracts/library-access";
import {
  charactersApi,
  personasApi,
  itemsApi,
  locationsApi,
  socialCardsApi,
  type ApiResult,
  type CreatedRef,
  type ItemDefinitionParts,
} from "@/lib/client/api";
import { parseOr } from "@/lib/parse";
import { itemCardChips, itemCardGroup, itemFacetDefs, type CardGroup, type FacetDef } from "./item-facets";
import {
  characterCardChips,
  characterFacetDefs,
  locationCardChips,
  locationFacetDefs,
  socialCardChips,
  socialCardFacetDefs,
} from "./library-facets";


export type LibraryEntity = "characters" | "locations" | "items" | "social-cards" | "personas";

export interface LibraryCard {
  id: string;
  name: string;
  description?: string;
  tags: readonly string[];
  imageId: string | null;
  kind?: string;
  /** Items only: the definition facet slice driving chips/facets/grouping. */
  definition?: ItemDefinitionParts;
  /** Characters only (library-facets.ts). */
  speciesId?: string | null;
  gender?: string | null;
  /** Locations only. */
  scale?: string | null;
  /** Social cards only: the definition slice driving tier/trigger facets + chips. */
  card?: SocialReactionCardExtras;
}

export type SortOption = "updated" | "name";

interface ListArgs {
  q: string;
  /** Comma-joined active tags (ANDed server-side). */
  tag: string;
  scope: Scope;
  sort: SortOption;
}

export interface EntityConfig {
  title: string;
  blurb: string;
  basePath: string;
  /** Characters only: the toolbar and empty-state actions create a blank
   *  character and open it with the creation-brief panel expanded, instead
   *  of the plain create-on-new New button. */
  forge?: boolean;
  emptyTitle: string;
  emptyBody: string;
  newName: string;
  square: boolean;
  /** Shareable entities get the All/Public/Owned visibility toggle (auth.md);
   *  worlds/sessions aren't shareable, so they don't. */
  shareable?: boolean;
  /** Sort control (Recent/Name) — kinds whose list API routes through searchLibraryIds. */
  sortable?: boolean;
  /** Grid ⇄ list density toggle (the list row renders cardChips). */
  viewToggle?: boolean;
  /** `scope` drives the discovery gallery (all shareable kinds honor it). */
  list: (args: ListArgs) => Promise<ApiResult<LibraryCard[]>>;
  /** `bucket` is the active type bucket ("all" when none), so New lands in the type
   *  being browsed; `name` is the randomized placeholder (create-on-new). */
  create: (args: { bucket: string; name: string }) => Promise<ApiResult<CreatedRef>>;
  /** Optional segmented type-buckets over a card field (items use `kind`). */
  buckets?: {
    field: (card: LibraryCard) => string | undefined;
    options: { id: string; label: string }[];
    /** Initial selected bucket; also suppresses the "All" tab when set (items: default to the closet view). */
    defaultId?: string;
  };
  /** Registry-backed facet chip rows — filter the loaded set client-side. */
  facets?: FacetDef<LibraryCard>[];
  /** Grouped sections for the unfiltered browse (items: the "closet" view); null = flat. */
  groupCards?: (card: LibraryCard, bucket: string) => CardGroup | null;
  /** Compact structured chips on cards/rows (items: category + color). */
  cardChips?: (card: LibraryCard) => { label: string; swatch?: string }[];
  /** Optional per-card quick action (hover-revealed; characters use it for "Chat"). */
  cardAction?: { label: string; ariaLabel: (card: LibraryCard) => string; href: (card: LibraryCard) => string };
  /** Optional per-card Duplicate (hover-revealed): snapshot-copy via the kind's
   *  clone endpoint, then open the copy. Works on public cards too (copy-on-use). */
  clone?: (id: string) => Promise<ApiResult<CreatedRef>>;
  /** Optional batch image generation for the given entity ids (those visible
   *  under the active filter) that are still missing an image. */
  generateImages?: (ids: readonly string[]) => Promise<ApiResult<{ queued: number }>>;
  /** Optional facet backfill (items "Organize"): classify
   *  the visible entities still missing facet fields. Only absent fields are
   *  ever written server-side, so it's always safe to press again. */
  organize?: {
    run: (ids: readonly string[]) => Promise<ApiResult<{ queued: number }>>;
    isMissingFacets: (card: LibraryCard) => boolean;
  };
}

export const libraryEntityConfigs: Record<LibraryEntity, EntityConfig> = {
  characters: {
    title: "Characters",
    blurb: "Reusable characters your worlds can cast.",
    basePath: "/characters",
    forge: true,
    emptyTitle: "No characters yet",
    emptyBody: "Forge one from a one-line concept, or start from a blank profile.",
    newName: "Untitled character",
    square: true,
    shareable: true,
    sortable: true,
    viewToggle: true,
    list: async ({ q, tag, scope, sort }) => {
      const result = await charactersApi.list({ q, tag, scope, sort });
      return result.ok
        ? { ok: true, data: result.data.map((c) => ({ ...c, imageId: c.avatarImageId })) }
        : result;
    },
    create: ({ name }) => charactersApi.createBlankWithPrefill(name),
    facets: characterFacetDefs<LibraryCard>(),
    cardChips: characterCardChips,
    // The Chats-hub entry point:
    // ?new= opens the new-conversation dialog pre-picked with this character.
    cardAction: {
      label: "Chat",
      ariaLabel: (card) => `Chat with ${card.name}`,
      href: (card) => `/chat?new=${card.id}`,
    },
    clone: (id) => charactersApi.clone(id),
  },
  locations: {
    title: "Locations",
    blurb: "Reusable places worlds can pull from.",
    basePath: "/locations",
    emptyTitle: "No locations yet",
    emptyBody: "Locations are usually forged with a world, but you can build them by hand too.",
    newName: "Untitled location",
    square: false,
    shareable: true,
    sortable: true,
    viewToggle: true,
    list: ({ q, tag, scope, sort }) => locationsApi.list({ q, tag, scope, sort }),
    create: ({ name }) => locationsApi.create({ name }),
    facets: locationFacetDefs<LibraryCard>(),
    cardChips: locationCardChips,
    generateImages: (ids) => locationsApi.generateMissingImages(ids),
  },
  items: {
    title: "Items",
    blurb: "Clothing, objects and containers.",
    basePath: "/items",
    emptyTitle: "No items yet",
    emptyBody: "Clothing drives wardrobe visibility in play; objects and containers furnish locations.",
    newName: "Untitled item",
    square: true,
    shareable: true,
    sortable: true,
    viewToggle: true,
    list: ({ q, tag, scope, sort }) => itemsApi.list({ q, tag, scope, sort }),
    // New creates in the bucket being browsed (the bucket ids ARE the item kinds).
    create: ({ bucket, name }) => itemsApi.create({ name, kind: parseOr(itemKindSchema, bucket, "clothing") }),
    buckets: {
      field: (card) => card.kind,
      options: [
        { id: "clothing", label: "Clothing" },
        { id: "object", label: "Object" },
        { id: "container", label: "Container" },
      ],
      defaultId: "clothing",
    },
    facets: itemFacetDefs<LibraryCard>(),
    groupCards: itemCardGroup,
    cardChips: itemCardChips,
    clone: (id) => itemsApi.clone(id),
    generateImages: (ids) => itemsApi.generateMissingImages(ids),
    organize: {
      run: (ids) => itemsApi.classifyMissing(ids),
      isMissingFacets: (card) => {
        const d = card.definition;
        if (!d) return false;
        if (card.kind === "clothing") {
          const missingSubtype = clothingSubtypesForCategory(d.category).length > 0 && !d.subtype;
          return !d.category || !d.wearer || d.layer === null || !d.color || missingSubtype;
        }
        if (card.kind === "object") return !d.subtype || !d.color;
        return !d.color; // container
      },
    },
  },
  "social-cards": {
    title: "Social cards",
    blurb: "Importable taboos and social rules that shape how characters react.",
    basePath: "/social-cards",
    emptyTitle: "No social cards yet",
    emptyBody: "Build a taboo or social rule, then attach it to a world's fabric or a character's lines.",
    newName: "Untitled card",
    square: true,
    shareable: true,
    sortable: true,
    viewToggle: true,
    list: async ({ q, tag, scope, sort }) => {
      const result = await socialCardsApi.list({ q, tag, scope, sort });
      return result.ok
        ? {
            ok: true,
            data: result.data.map((c) => ({
              id: c.id,
              name: c.name,
              description: c.description,
              tags: c.tags,
              imageId: null,
              kind: c.definition.kind,
              card: c.definition,
            })),
          }
        : result;
    },
    // New creates in the bucket being browsed ("All" falls back to the schema default).
    create: ({ bucket, name }) =>
      socialCardsApi.create(bucket === "all" ? { name } : { name, definition: { kind: bucket } }),
    buckets: {
      field: (card) => card.kind,
      options: [
        { id: "social_rule", label: "Social rule" },
        { id: "taboo", label: "Taboo" },
      ],
    },
    facets: socialCardFacetDefs<LibraryCard>(),
    cardChips: socialCardChips,
  },
  personas: {
    title: "Personas",
    blurb: "Who you are when you talk to a character — your body, wardrobe and bio.",
    basePath: "/personas",
    emptyTitle: "No personas yet",
    emptyBody: "Build one to play as. Give it a title you'll recognise, a name the character calls you, and a body.",
    newName: "Untitled persona",
    square: true,
    // Not shareable (no visibility column — a persona is *you*), so no scope toggle
    // and no clone; sortable/viewToggle come free from searchLibraryIds.
    sortable: true,
    viewToggle: true,
    list: async ({ q, tag, sort }) => {
      const result = await personasApi.list({ q, tag, sort });
      return result.ok
        ? {
            ok: true,
            data: result.data.map((p) => ({
              id: p.id,
              // The CARD shows the title — it is the per-owner-unique label the owner
              // recognises. The in-fiction `name` rides the description line, since two
              // personas may share it (that separation is the whole point of `title`).
              name: p.title,
              description: `Plays as ${p.name}`,
              tags: p.tags,
              imageId: p.avatarImageId,
            }))
          }
        : result;
    },
    // Title and name both start from the randomized placeholder; the editor splits them.
    create: ({ name }) => personasApi.create({ title: name, name }),
  },
};
