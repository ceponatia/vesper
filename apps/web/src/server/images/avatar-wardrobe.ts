import type { BraOverrides } from "@/contracts/items/bra-overrides";
import type { HairOcclusion } from "@/contracts/items/hair-occlusion";
import {
  resolveGarmentVisibility,
  type WornGarmentPart,
  type WornItemInput,
} from "@/contracts/items/visibility";
import type { ClothingLayer } from "@/contracts/items/item";
import {
  garmentActorForCharacter,
  syncWornGarments,
  type GarmentSeed,
} from "@/contracts/items/garment-store";
import { emptyChatGarmentStore } from "@/contracts/items/garment-instance";
import { DiagnosticCollector } from "@/contracts/diagnostics";
import { logDiagnostics } from "@/server/log";
import { sceneBodyZoneOf } from "@/contracts/affordances/scene";
import type { VisualFramingBand } from "@/contracts/visual-state";
import type { VisualStateLaneGarments } from "@/server/visual-state";

/**
 * The default-outfit wardrobe as the image lanes load it, and its one mapping
 * onto the shared worn-item shape.
 *
 * A standalone render uses the full wardrobe
 * for coverage and camera perception, then materializes the visible rows into
 * the same garment-owner contract a chat lane uses. Both halves consume
 * {@link toWornInputs}, so garment identity cannot drift from what the cut says
 * is visible or what its coverage hides.
 */

/** The portrait studio's rendering toggle; recorded on the row's meta, never phrased. */
export type AvatarStyle = "realistic" | "stylized";

/** A default-outfit garment as loaded, before any coverage or occlusion read. */
export interface AvatarWardrobeItem {
  /** Item-definition id (chat-wardrobe-parity — the chat worn list keys by it); absent for avatar-only use. */
  id?: string;
  name: string;
  coverage: readonly string[];
  layer?: number | null;
  opacity?: "opaque" | "sheer";
  description?: string;
  appearance?: string;
  /** Clothing subtype id (contracts/items/subtypes) — resolved to its label where a phrase is built. */
  subtype?: string | null;
  /**
   * The RESOLVED hair-occlusion band (`hairOcclusionForItem`: item override,
   * else subtype default) — set by the loader, sparse when it resolves to
   * `none`. Rides every worn row this item expands to, so the shared resolver
   * (`resolveHairOcclusion`) answers over the same rows exposure reads.
   */
  hairOcclusion?: HairOcclusion;
  /**
   * `clothingCategories` id. NEVER prompt-bearing
   * (docs/character-chat/prompts.md §Style rules for prompt text) — it rides
   * here only so the garment store can pick a part template when it instantiates
   * this definition.
   */
  category?: string;
  /** Mechanical settings for newly materialized Bra instances, not prompt wording. */
  braOverrides?: BraOverrides;
  /** Authoring tags — a material-inference input for the garment store, never prompt text. */
  tags?: readonly string[];
  /**
   * The garment INSTANCE id when this item came from the chat garment store
   * (clothing-state-graph slice 3). Absent for a plain definition list, which
   * then keys on its position — see `wardrobeGarmentKey`.
   */
  garmentId?: string;
  /**
   * Presentation-aware per-part coverage from the garment store. When present it
   * REPLACES the flat `coverage` for occlusion, so a rolled left sleeve exposes a
   * left forearm without the right one following. `coverage` still carries the
   * union (the flat read every other consumer uses).
   */
  parts?: readonly WornGarmentPart[];
}

/**
 * The GARMENT key for one wardrobe row — the instance id when the garment store
 * owns this item, else its position in the list. The single place a key is
 * derived, so a renderer never re-invents `String(index)` and then mismatches a
 * per-part expansion (slice-0 audit finding 3).
 */
export function wardrobeGarmentKey(item: AvatarWardrobeItem, index: number): string {
  return item.garmentId ?? `w${index}`;
}

/**
 * For a reference view, keep the saved item's name and authored visual detail
 * together in the garment fact. The description may already contain the name;
 * avoid repeating it in that case. The adapter supplies a subtype label when
 * needed, so it does not need to be embedded in this name.
 */
function wardrobeVisualPhrase(item: AvatarWardrobeItem): string {
  const name = item.name.trim();
  const description = item.description?.trim();
  const lead =
    description === undefined || description.length === 0 || description.toLowerCase() === name.toLowerCase()
      ? name
      : description.toLowerCase().includes(name.toLowerCase())
        ? description
        : `${name}: ${description}`;
  const appearance = item.appearance?.trim();
  const phrase = appearance === undefined || appearance.length === 0 || lead.toLowerCase().includes(appearance.toLowerCase())
    ? lead
    : `${lead} (${appearance})`;
  // Garment instances cap their name at 120 characters. Crossing that bound
  // makes the store replace the whole phrase with "garment", losing identity.
  if (phrase.length <= 120) return phrase;
  const boundedName = name.slice(0, 120);
  const descriptionDetail = description === undefined || description.length === 0
    || description.toLowerCase() === name.toLowerCase()
    ? undefined
    : description;
  const appearanceDetail = appearance === undefined || appearance.length === 0
    || appearance.toLowerCase() === name.toLowerCase()
    || appearance.toLowerCase() === descriptionDetail?.toLowerCase()
    ? undefined
    : appearance;
  if (descriptionDetail === undefined || appearanceDetail === undefined) {
    const detail = appearanceDetail ?? descriptionDetail;
    const room = 120 - boundedName.length - 2;
    return detail === undefined || room <= 0 ? boundedName : `${boundedName}: ${detail.slice(0, room).trimEnd()}`;
  }
  const room = 120 - boundedName.length - 4; // ": " and "; "
  if (room < 2) return boundedName;
  // Reserve a short description excerpt, then give explicit appearance first
  // claim on the remaining space. A long description must not erase trim or color.
  const reservedDescription = Math.min(descriptionDetail.length, Math.max(1, Math.floor(room / 3)));
  const appearanceLength = Math.min(appearanceDetail.length, room - reservedDescription);
  const descriptionLength = Math.min(descriptionDetail.length, room - appearanceLength);
  return `${boundedName}: ${descriptionDetail.slice(0, descriptionLength).trimEnd()}; ${appearanceDetail.slice(0, appearanceLength).trimEnd()}`;
}

function clampWornLayer(layer: number): ClothingLayer {
  return layer <= 0 ? 0 : layer === 1 ? 1 : layer === 2 ? 2 : 3;
}

/**
 * Map raw wardrobe rows to the shared worn-item shape — the single source for
 * BOTH garment visibility (`resolveGarmentVisibility`) and coverage/exposure
 * (`exposedRegions`), so the two can never disagree about what a garment covers.
 *
 * A store-backed item expands to ONE ROW PER COVERING PART (slice 3): each row
 * carries its own coverage and the garment's id, so occlusion is resolved at part
 * granularity and renderers roll back up by `garmentId`. Parts covering nothing
 * never occlude anything, so they are omitted; a garment covering nothing at all
 * still gets one row, which keeps coverage-less pieces (jewelry, props) visible.
 */
export function toWornInputs(items: ReadonlyArray<AvatarWardrobeItem>): WornItemInput[] {
  return items.flatMap((item, index): WornItemInput[] => {
    const garmentId = wardrobeGarmentKey(item, index);
    const layer = clampWornLayer(item.layer ?? 1);
    const opacity = item.opacity ?? "opaque";
    const hairOcclusion = item.hairOcclusion === undefined ? {} : { hairOcclusion: item.hairOcclusion };
    const covering = (item.parts ?? []).filter((part) => part.coverage.length > 0);
    if (covering.length === 0) {
      return [{ instanceId: garmentId, garmentId, name: item.name, coverage: item.coverage, layer, opacity, ...hairOcclusion }];
    }
    return covering.map((part) => ({
      instanceId: `${garmentId}:${part.partId}`,
      garmentId,
      name: item.name,
      coverage: part.coverage,
      layer: clampWornLayer(layer + (part.layerOffset ?? 0)),
      opacity,
      ...hairOcclusion,
    }));
  });
}

const FRAME_ZONES: Readonly<Record<VisualFramingBand, ReadonlySet<string>>> = {
  close_up: new Set(["head"]),
  portrait: new Set(["head", "torso"]),
  waist_up: new Set(["head", "torso", "arms"]),
  full_figure: new Set(["head", "torso", "arms", "pelvis", "legs"]),
  wide: new Set(["head", "torso", "arms", "pelvis", "legs"]),
};

function garmentReachesFrame(item: AvatarWardrobeItem, framing: VisualFramingBand): boolean {
  // Coverage-free pieces are placement-bearing accessories or props. The
  // wardrobe visibility resolver deliberately treats them as visible; without
  // a location owner, retaining them is more honest than guessing them away.
  if (item.coverage.length === 0) return true;
  const zones = FRAME_ZONES[framing];
  return item.coverage.some((locationId) => {
    const zone = sceneBodyZoneOf(locationId);
    return zone !== undefined && zones.has(zone);
  });
}

/**
 * Materialize the visible default outfit through the same garment-owner
 * contract a committed chat uses. The full wardrobe remains the source for
 * exposure and hair concealment; this store contains only garment identities
 * that can appear in the requested frame, so a waist-up portrait names a
 * kimono and never out-of-frame slippers.
 */
export function standaloneWardrobeGarments(input: {
  readonly characterId: string;
  readonly wardrobe: ReadonlyArray<AvatarWardrobeItem>;
  readonly framing: VisualFramingBand;
  /** Reference views need saved visual detail absent from a cropped portrait. */
  readonly includeSavedDetails?: boolean;
}): VisualStateLaneGarments {
  const worn = toWornInputs(input.wardrobe);
  const visibility = resolveGarmentVisibility(worn);
  const visibleRows = input.wardrobe
    .map((item, index) => ({ item, index, garmentKey: wardrobeGarmentKey(item, index) }))
    .filter(
      ({ item, garmentKey }) =>
        visibility.get(garmentKey) !== "hidden" && garmentReachesFrame(item, input.framing),
    )
    .map(({ item, index, garmentKey }) => ({
      item,
      index,
      garmentKey,
      // Definition ids are unique per row so two copies of one definition stay
      // two instances. The handle is provenance only and never reaches prose.
      definitionId: `standalone:${garmentKey}:${index}`,
    }));
  const seeds = new Map<string, GarmentSeed>();
  for (const row of visibleRows) {
    seeds.set(row.definitionId, {
      definitionId: row.definitionId,
      // Other standalone lanes retain their existing name-only garment facts.
      name: input.includeSavedDetails === true ? wardrobeVisualPhrase(row.item) : row.item.name,
      coverage: row.item.coverage,
      ...(row.item.hairOcclusion === undefined ? {} : { hairOcclusion: row.item.hairOcclusion }),
      ...(row.item.category === undefined ? {} : { categoryId: row.item.category }),
      ...(row.item.braOverrides === undefined ? {} : { braOverrides: row.item.braOverrides }),
    });
  }
  const actorId = garmentActorForCharacter(input.characterId);
  let sequence = 0;
  // This lane has no sink to thread: it builds a throwaway store per render from
  // rows it was handed. The reconcile can still degrade — a structurally invalid
  // graph abandons the pass and returns the EMPTY store — and that costs every
  // garment IDENTITY in the digest, silently, on every render until the row is
  // fixed. (Exposure is safe regardless: it comes from `toWornInputs(wardrobe)`
  // over the full wardrobe, and the lane already omits `garments` entirely when
  // coverage is unreadable.) Collecting locally and logging is what
  // `logDiagnostics` exists for — a degradation nobody supplied a sink for is
  // otherwise a failure with no record (docs/resilience.md §8).
  const diagnostics = new DiagnosticCollector();
  const store = syncWornGarments({
    store: emptyChatGarmentStore(),
    actorId,
    wornDefinitionIds: visibleRows.map((row) => row.definitionId),
    seeds,
    mintId: () => `standalone:${input.characterId}:garment:${sequence++}`,
    atMinutes: 0,
    sink: diagnostics,
  });
  if (diagnostics.items.length > 0) {
    logDiagnostics("images.standalone_wardrobe", diagnostics.items, {
      characterId: input.characterId,
      garmentRows: visibleRows.length,
      materialized: store.instances.length,
    });
  }
  const rowByDefinition = new Map(visibleRows.map((row) => [row.definitionId, row]));
  const layersByGarmentId = new Map<string, number>();
  const categoriesByGarmentId = new Map<string, string>();
  const subtypesByGarmentId = new Map<string, string>();
  for (const instance of store.instances) {
    if (instance.definitionId === undefined) continue;
    const row = rowByDefinition.get(instance.definitionId);
    if (row === undefined) continue;
    layersByGarmentId.set(instance.id, clampWornLayer(row.item.layer ?? 1));
    if (row.item.category !== undefined) categoriesByGarmentId.set(instance.id, row.item.category);
    if (row.item.subtype !== null && row.item.subtype !== undefined) subtypesByGarmentId.set(instance.id, row.item.subtype);
  }
  return {
    store,
    actorId,
    layersByGarmentId,
    categoriesByGarmentId,
    subtypesByGarmentId,
  };
}
