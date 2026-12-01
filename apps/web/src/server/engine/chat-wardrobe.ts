import {
  actorHasGarmentInstances,
  diag,
  exposedRegions,
  FULLY_COVERED,
  garmentEffectiveCoverage,
  GARMENT_PLAYER_ACTOR,
  intimateRegionsBare,
  outfitItems,
  resolveGarmentBlueprint,
  resolveHairOcclusion,
  resolveWardrobeVisibility,
  wornGarmentInstances,
  HAIR_OCCLUSION_NONE,
  type ChatGarmentStore,
  type ChatPlayerState,
  type CharacterProfile,
  type DiagnosticSink,
  type GarmentBlueprint,
  type GarmentDescriptor,
  type GarmentInstanceState,
  type HairOcclusion,
  type PersonaProfile,
  type RegionExposure,
  type WornItemInput,
  type WornVisibility,
} from "@/contracts";
import {
  loadDefaultWardrobeWithRevisions,
  toWornInputs,
  wardrobeOutfitText,
  type AvatarWardrobeItem,
  type AvatarWardrobeLoad,
} from "../images";
export { seededOutfitMarker } from "./chat-outfit-marker";

/**
 * The chat wardrobe resolution seam. The ONE place worn state is turned into what the
 * prompt, scene image, and look-key consume — a rendered garment phrase +
 * coverage-computed exposure — reusing the session lane's renderers
 * (`wardrobeOutfitText`, `exposedRegions`) rather than re-forking them.
 *
 * Equipped definitions and reconciled instances are authoritative. Legacy prose
 * and manual flags are not wardrobe inputs.
 */

/** The chat wardrobe load: the resolved worn definitions plus the load's own failure markers. */
export type ChatWardrobeLoad = Omit<AvatarWardrobeLoad, "revisions">;

/**
 * Load the worn item definitions (id-keyed, coverage/layer/opacity/subtype/sensory)
 * WITH the load's failure markers — reuses the avatar loader. This is the seam
 * every exposure or mint consumer reads through (`resolveChatWardrobe`,
 * `resolvePlayerWardrobe`, `syncChatGarments`): a `failed` or
 * coverage-unreliable load is unknown state that must degrade toward
 * covered/no-op, never read as a bare body or become durable minted state.
 */
export async function loadChatWardrobeWithStatus(
  ownerId: string,
  itemIds: readonly string[],
  sink?: DiagnosticSink,
): Promise<ChatWardrobeLoad> {
  const { wardrobe, failed, coverageUnreliableIds } = await loadDefaultWardrobeWithRevisions(ownerId, itemIds, sink);
  return {
    wardrobe,
    ...(failed === undefined ? {} : { failed }),
    ...(coverageUnreliableIds === undefined ? {} : { coverageUnreliableIds }),
  };
}

/**
 * The failure-BLIND convenience read: just the items. For descriptor matching,
 * pool listing and phrase renders, where an empty degraded read is already the
 * safe outcome and the load reports itself (`images.avatar.outfit_load_failed`).
 * Never for exposure or minting — those go through `loadChatWardrobeWithStatus`
 * so a DB blip cannot become a bare body.
 */
export async function loadChatWardrobe(
  ownerId: string,
  itemIds: readonly string[],
  sink?: DiagnosticSink,
): Promise<AvatarWardrobeItem[]> {
  return (await loadChatWardrobeWithStatus(ownerId, itemIds, sink)).wardrobe;
}

/**
 * One worn garment INSTANCE as a wardrobe item.
 *
 * The split of authority: the STORE owns coverage — per part, after presentation
 * has subtracted whatever a rolled sleeve or open placket takes away (OQ6) — and
 * the library DEFINITION owns phrasing plus the layer/opacity semantics the
 * occlusion pass has always used. A garment whose library row is gone still reads
 * (its name, blueprint and hair-occlusion band were snapshotted at mint time), it
 * simply drops out of the definition-id look key.
 *
 * The band is the one field with two sources, and the choice is by PRESENCE of
 * the definition, never a `??` chain: a live definition's band is authoritative
 * even when it is absent (= `none`), so an item-editor override that cleared a
 * hijab's band cannot be undone by the instance's stale `full`; only an orphan
 * reads its snapshot. An orphan minted before the snapshot existed carries none
 * and reads `none` — unknown resolves toward showing hair.
 */
export function garmentWardrobeItem(
  instance: GarmentInstanceState,
  blueprint: GarmentBlueprint,
  definition: AvatarWardrobeItem | undefined,
): AvatarWardrobeItem {
  const effective = garmentEffectiveCoverage(instance, blueprint);
  const hairOcclusion = definition !== undefined ? definition.hairOcclusion : instance.hairOcclusion;
  return {
    ...(definition ?? { name: instance.name, coverage: [] }),
    garmentId: instance.id,
    name: definition?.name ?? instance.name,
    ...(hairOcclusion === undefined || hairOcclusion === HAIR_OCCLUSION_NONE ? {} : { hairOcclusion }),
    coverage: effective.covers,
    parts: effective.parts.map((part) => ({
      partId: part.partId,
      coverage: part.covers,
      ...(part.layerOffset === 0 ? {} : { layerOffset: part.layerOffset }),
    })),
  };
}

/**
 * An actor's worn garments as wardrobe items, presentation-aware. ONE item per
 * worn INSTANCE (not per definition id), so two copies of the same shirt are two
 * items and a garment with no library provenance still appears.
 *
 * Returned as a load, not a bare array: an instance whose blueprint resolution
 * is unreliable — the hash dangles, or the snapshot parsed degraded — has `[]`
 * coverage that would read exactly the regions that garment covers as BARE.
 * Those instance ids ride `coverageUnreliableIds` so the exposure consumers
 * degrade to covered, the same arm the definition loader uses for an
 * unreadable coverage column.
 */
export async function loadGarmentWardrobeItems(
  store: ChatGarmentStore,
  actorId: string,
  ownerId: string,
  sink?: DiagnosticSink,
): Promise<ChatWardrobeLoad> {
  const instances = wornGarmentInstances(store, actorId);
  if (instances.length === 0) return { wardrobe: [] };
  const definitionIds = [...new Set(instances.flatMap((i) => (i.definitionId ? [i.definitionId] : [])))];
  const definitions = await loadChatWardrobeWithStatus(ownerId, definitionIds, sink);
  const coverageUnreliable = new Set(definitions.coverageUnreliableIds);
  const byId = new Map(definitions.wardrobe.flatMap((item) => (item.id ? [[item.id, item] as const] : [])));
  const unreliableIds: string[] = [];
  const wardrobe = instances.map((instance) => {
    const resolution = resolveGarmentBlueprint(store, instance);
    if (!resolution.reliable || !instance.definitionId || !byId.has(instance.definitionId) ||
      coverageUnreliable.has(instance.definitionId)) unreliableIds.push(instance.id);
    return garmentWardrobeItem(
      instance,
      resolution.blueprint,
      instance.definitionId ? byId.get(instance.definitionId) : undefined,
    );
  });
  if (unreliableIds.length > 0) {
    sink?.push(
      diag("warn", "chat_garments.blueprint_unreliable", "worn garment definition or blueprint missing or degraded — coverage unknown", {
        context: { actorId, instanceIds: unreliableIds },
      }),
    );
  }
  return {
    wardrobe: wardrobe.filter((item) => item.id !== undefined),
    ...(definitions.failed === true ? { failed: true } : {}),
    ...(unreliableIds.length > 0 ? { coverageUnreliableIds: unreliableIds } : {}),
  };
}

/** Loaded wardrobe items → the pure garment-matching descriptors the archivist fold resolves against. */
export function wardrobeDescriptors(items: readonly AvatarWardrobeItem[]): GarmentDescriptor[] {
  return items.flatMap((item) =>
    item.id
      ? [{ id: item.id, name: item.name, subtype: item.subtype, description: item.description }]
      : [],
  );
}

/** The resolved chat wardrobe every downstream surface (prompt / scene image / look key) reads. */
export interface ResolvedChatWardrobe {
  /** Rendered garment phrase — equipped items only, occlusion-filtered and subtype-led. */
  garments: string;
  /** Checked equipped items only; absent for free-text or unreliable wardrobe reads. */
  visibleEquipped?: string;
  /** Scene planner's view from this same resolve. Empty is a confirmed empty wardrobe. */
  sceneWardrobe?: { status: "known"; description: string } | { status: "unavailable" };
  /** Coverage from the equipped set, or covered when unknown. */
  exposure: RegionExposure;
  /** "Intimate areas bared" — the prompt tone-steer + legacy look-key flag (coverage-accurate). */
  exposed: boolean;
  /**
   * How much of this actor's hair their WORN headwear hides — the strongest
   * band over the worn rows (`resolveHairOcclusion`, docs/contracts/items/README.md
   * §Hair occlusion), resolved ONCE here so the image prompt, the narrator
   * prompt and the hair-affordance read all carry one answer. `none` on the
   * free-text path: an unread wardrobe hides nothing it can name.
   */
  hairOcclusion: HairOcclusion;
  /** The worn item ids (structured path) — the look-key fingerprint. */
  wornItemIds: string[];
  /** The free-text overlay/fallback carried alongside (look-key input). */
  overlay: string;
  /**
   * The occlusion verdict per coverage row: `garmentId:partId`, plus a bare
   * `garmentId` for a garment whose parts cover nothing (slice 6).
   *
   * It falls out of the SAME `toWornInputs` pass that computes exposure — no
   * second resolve, no second truth — and it is what lets the cue ranker honor
   * "hidden parts cannot produce visual cues" without re-deriving occlusion.
   * Empty on the free-text path, where there are no parts to hide.
   */
  partVisibility: Record<string, WornVisibility>;
  /**
   * The coverage rows this resolve was computed from — the SAME `toWornInputs`
   * pass that produced `exposure` and `partVisibility`, handed on so the
   * affordance adapter can read coverage of
   * an arbitrary body location without a second item load or a second occlusion
   * model.
   *
   * **`undefined` means the wardrobe could not be read at all** — the free-text /
   * legacy path, where nobody knows what is actually on this body. That is a
   * different claim from `[]` ("read it; they are wearing nothing"), and the
   * distinction is load-bearing: the adapter fails closed on `undefined` and goes
   * silent rather than assuming an uncovered head.
   */
  worn?: readonly WornItemInput[];
  /**
   * The structured item load could not be TRUSTED: the lookup threw
   * (`images.avatar.outfit_load_failed`) or ≥1 row's coverage column was
   * unreadable (`images.avatar.coverage_unreadable`). The resolve above is a
   * covered-degraded stand-in, not the wardrobe truth — prompt consumers may
   * still read it, but a consumer that MINTS durable state from a resolve (the
   * look lane's key compare + keep-latest purge) must skip and let the next
   * change retry. Never set for a load that succeeded over genuinely deleted
   * rows: that degraded resolve is the best read there will ever be, and
   * skipping it would park the look forever.
   */
  unreliable?: boolean;
}

/** The resolved hair-occlusion band over the shared worn inputs — every row is worn by construction. */
function hairOcclusionOf(worn: readonly WornItemInput[]): HairOcclusion {
  return resolveHairOcclusion(worn.map((row) => ({ worn: true, hairOcclusion: row.hairOcclusion })));
}

/** Per-row occlusion from the shared worn inputs (one pass, reused by exposure). */
function partVisibilityOf(worn: readonly WornItemInput[]): Record<string, WornVisibility> {
  return Object.fromEntries(resolveWardrobeVisibility([...worn]).map((view) => [view.instanceId, view.visibility]));
}

/** True when the garment store owns this actor’s equipped set. */
function garmentActorModelled(garments: ChatGarmentStore | undefined, actorId: string | undefined): boolean {
  return Boolean(garments?.seeded && actorId && actorHasGarmentInstances(garments, actorId));
}

/** Resolve equipped wardrobe and coverage for narration, scenes, and looks. */
export async function resolveChatWardrobe(
  state: {
    wornItemIds: readonly string[];
    wardrobeKnown?: boolean;
    outfit?: string;
    outfitExposed?: boolean;
    garments?: ChatGarmentStore;
    garmentActorId?: string;
  },
  ownerId: string,
  _profile: CharacterProfile,
  sink?: DiagnosticSink,
): Promise<ResolvedChatWardrobe> {
  const modelled = garmentActorModelled(state.garments, state.garmentActorId);
  // The garment store is the truth once this actor is modelled: its instances
  // carry presentation-aware per-part coverage (slice 3), which the shared
  // renderers below consume exactly as they consume a plain definition list.
  // Its load carries the same coverage-unreliable arm as the definition loader:
  // a dangling or degraded blueprint covers nothing, and reading that emptiness
  // as bare is exactly the failure class this resolve degrades against.
  const load: ChatWardrobeLoad =
    modelled && state.garments && state.garmentActorId
      ? await loadGarmentWardrobeItems(state.garments, state.garmentActorId, ownerId, sink)
      : state.wornItemIds.length > 0
        ? await loadChatWardrobeWithStatus(ownerId, state.wornItemIds, sink)
        : { wardrobe: [] };
  const items = load.wardrobe;
  if (items.length > 0) {
    const garmentPhrase = wardrobeOutfitText(items);
    // ONE pass over the coverage rows feeds exposure, occlusion, and the
    // affordance adapter's coverage read — three consumers, one truth.
    const worn = toWornInputs(items);
    // A load carrying a coverage-unreliable row cannot answer exposure: the bad
    // row's `[]` coverage would read exactly the regions that garment covers as
    // bare. Unknown is covered, never bare — the whole readout degrades to
    // FULLY_COVERED and the resolve is marked, while the phrase and occlusion
    // keep the real items (their names parsed fine; only coverage is unknown).
    const coverageUnreliable = (load.coverageUnreliableIds?.length ?? 0) > 0;
    // Without the full legacy stack we cannot know which survivors are visible.
    // Keep this narrower read out of the existing image and overlay pathways.
    const resolvedIds = new Set(items.map((item) => item.id));
    const missingEquipped = !modelled && state.wornItemIds.some((id) => !resolvedIds.has(id));
    const exposure = coverageUnreliable || missingEquipped ? FULLY_COVERED : exposedRegions(worn);
    const garments = garmentPhrase;
    return {
      garments,
      sceneWardrobe: coverageUnreliable || missingEquipped
        ? { status: "unavailable" }
        : { status: "known", description: garments },
      exposure,
      exposed: intimateRegionsBare(exposure),
      // Independent of coverage, so an unreliable coverage column still answers it.
      hairOcclusion: hairOcclusionOf(worn),
      // Only the ids that actually resolved key the look (a deleted item drops out).
      wornItemIds: items.flatMap((i) => (i.id ? [i.id] : [])),
      overlay: "",
      partVisibility: partVisibilityOf(worn),
      // `worn`'s contract makes `undefined` mean "could not be read": a
      // coverage read through an unreliable row would claim bare skin at the
      // locations it actually covers, so the rows are withheld and the
      // affordance adapter fails closed.
      ...(coverageUnreliable ? { unreliable: true } : missingEquipped ? {} : { worn }),
      ...(!coverageUnreliable && !missingEquipped ? { visibleEquipped: garmentPhrase } : {}),
    };
  }
  const confirmedEmpty = (modelled || state.wardrobeKnown === true) && state.wornItemIds.length === 0 && load.failed !== true && !load.coverageUnreliableIds?.length;
  const exposure = confirmedEmpty ? exposedRegions([]) : FULLY_COVERED;
  return {
    garments: "",
    sceneWardrobe: confirmedEmpty ? { status: "known", description: "" } : { status: "unavailable" },
    exposure,
    exposed: intimateRegionsBare(exposure),
    hairOcclusion: HAIR_OCCLUSION_NONE,
    wornItemIds: [],
    overlay: "",
    partVisibility: {},
    ...(confirmedEmpty ? { worn: [] } : {}),
    // A THROWN load is transient: mark the resolve so the mint consumers skip
    // it and the next change retries. Deleted rows stay unmarked — that
    // degraded resolve is permanent truth's best stand-in.
    ...(load.failed === true || load.coverageUnreliableIds?.length ? { unreliable: true } : {}),
  };
}

/**
 * The effective worn ids for the player: the persona's default preset until the wardrobe
 * has actually been seeded, the stored list after. PURE — shared by the read path
 * (`resolvePlayerWardrobe`) and the write path (the archivist's outfit fold), so the two
 * can never disagree about what the player had on before a change.
 */
export function playerWornIds(
  state: Pick<ChatPlayerState, "wornItemIds" | "seeded" | "outfitPresetId">,
  persona: Pick<PersonaProfile, "outfits"> | undefined,
): string[] {
  if (state.seeded) return [...state.wornItemIds];
  // Copied, not aliased: `outfitItems` hands back the preset's own array, and callers
  // treat this as the chat's mutable worn list — without the copy, taking a garment off
  // in one chat would edit the persona's saved outfit.
  return persona ? [...outfitItems(persona, state.outfitPresetId || undefined)] : [];
}

/** The player's resolved wardrobe — the same shape the character's resolves to, minus the free-text path. */
export interface ResolvedPlayerWardrobe {
  /** Rendered garment phrase — equipped items only, occlusion-filtered and subtype-led. */
  garments: string;
  /** Coverage from the equipped set, or covered when unknown. */
  exposure: RegionExposure;
  /** The character twin's band, same source and same law (see `ResolvedChatWardrobe.hairOcclusion`). */
  hairOcclusion: HairOcclusion;
  /** The ids that actually resolved — a deleted item drops out. */
  wornItemIds: string[];
  overlay: string;
  /** Per-row occlusion, same shape and same source as the character's (slice 6). */
  partVisibility: Record<string, WornVisibility>;
  /**
   * The coverage rows this resolve was computed from — the character twin's
   * field, and the same three-valued contract (see `ResolvedChatWardrobe.worn`).
   *
   * `undefined` means the wardrobe could not be READ: an unauthored persona, a
   * transient item-load failure, or an overlay-only look nobody modelled. `[]`
   * means it was read and this body is wearing nothing — the seeded-then-emptied
   * case the exposure branch below already treats as stripped.
   *
   * Added for the reply-scene contact leg, where the PLAYER can be the target
   * and their wardrobe follows the same law as any other body's. Until an NPC
   * could touch the player, nothing ever asked what lay over the player's own
   * surfaces, so this side of the wardrobe had no consumer.
   */
  worn?: readonly WornItemInput[];
  /** The character twin's marker, same contract (see `ResolvedChatWardrobe.unreliable`). */
  unreliable?: boolean;
}

/** Resolve player coverage from equipped items, using the authored preset before seeding. */
export async function resolvePlayerWardrobe(
  state: ChatPlayerState,
  ownerId: string,
  persona: PersonaProfile | undefined,
  sink?: DiagnosticSink,
  /** The chat's garment store — when the player is modelled it is the worn truth (slice 2). */
  garments?: ChatGarmentStore,
): Promise<ResolvedPlayerWardrobe> {
  const modelled = garmentActorModelled(garments, GARMENT_PLAYER_ACTOR);
  const ids = modelled ? [] : playerWornIds(state, persona);
  // The persisted worn list was only PARTIALLY readable (chat-player-state.ts):
  // the survivors are real garments — they keep the phrase, and the fold
  // baseline downstream — but they are not the COMPLETE wardrobe, and the
  // dropped element may have been the pants. Exposure computed from them would
  // establish bare regions out of corrupt data, so the resolve degrades exactly
  // like the coverage-unreliable arm below: covered, `worn` withheld, marked.
  // A modelled player is exempt — the garment store is the worn truth there,
  // this column is a projection the next write re-derives, and the marker
  // itself cannot persist (the schema strips and re-derives it on reparse).
  const wornIncomplete = !modelled && state.wornItemIdsIncomplete === true;
  const load: ChatWardrobeLoad =
    modelled && garments
      ? await loadGarmentWardrobeItems(garments, GARMENT_PLAYER_ACTOR, ownerId, sink)
      : ids.length > 0
        ? await loadChatWardrobeWithStatus(ownerId, ids, sink)
        : { wardrobe: [] };
  const items = load.wardrobe;
  if (items.length === 0) {
    const confirmedEmpty = !wornIncomplete && load.failed !== true && !load.coverageUnreliableIds?.length && ids.length === 0 &&
      (modelled ? state.wornItemIds.length === 0 : state.seeded && persona !== undefined && (state.wardrobeKnown === true || state.overlay.trim() === ""));
    return {
      garments: "",
      exposure: confirmedEmpty ? exposedRegions([]) : FULLY_COVERED,
      hairOcclusion: HAIR_OCCLUSION_NONE,
      wornItemIds: [],
      overlay: "",
      partVisibility: {},
      ...(confirmedEmpty ? { worn: [] } : {}),
      // A THROWN load — or an incomplete worn list whose survivors resolved to
      // nothing — marks the resolve as the character twin's does: a degraded
      // stand-in the mint consumers must not bake in.
      ...(load.failed === true || load.coverageUnreliableIds?.length || wornIncomplete ? { unreliable: true } : {}),
    };
  }
  const worn = toWornInputs(items);
  // The character twin's coverage-unreliable degrade: a bad row's `[]` coverage
  // must not read its regions bare, so the readout falls to covered and the
  // resolve is marked; `worn` is withheld so the contact/affordance reads fail
  // closed instead of finding bare skin under unreadable coverage. An
  // INCOMPLETE worn list is the same claim from the other side — here the rows
  // parse fine but rows are MISSING — and takes the same arm.
  const coverageUnreliable = (load.coverageUnreliableIds?.length ?? 0) > 0 || wornIncomplete;
  const resolvedIds = new Set(items.map((item) => item.id));
  const missingEquipped = !modelled && ids.some((id) => !resolvedIds.has(id));
  return {
    garments: wardrobeOutfitText(items),
    exposure: coverageUnreliable || missingEquipped ? FULLY_COVERED : exposedRegions(worn),
    hairOcclusion: hairOcclusionOf(worn),
    wornItemIds: items.flatMap((i) => (i.id ? [i.id] : [])),
    overlay: "",
    partVisibility: partVisibilityOf(worn),
    ...(coverageUnreliable ? { unreliable: true } : missingEquipped ? {} : { worn }),
  };
}
