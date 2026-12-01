import { describe, expect, it, vi } from "vitest";
import {
  applyGarmentOperations,
  chatPlayerStateSchema,
  DiagnosticCollector,
  emptyCharacterProfile,
  emptyChatPlayerState,
  emptyGarmentPresentationState,
  exposedRegions,
  FULLY_COVERED,
  garmentActorForCharacter,
  garmentBlueprintForSeed,
  garmentBlueprintHash,
  emptyChatGarmentStore,
  personaProfileSchema,
  pristineGarmentConditionState,
  resolveGarmentVisibility,
  syncWornGarments,
  type ChatGarmentStore,
  type GarmentBlueprint,
  type GarmentInstanceState,
  type GarmentSeed,
  emptyGarmentCueState,
} from "@/contracts";
// The degraded-load shape, without Postgres: by default every `db()` throws, so
// the wardrobe load catches, reports `images.avatar.outfit_load_failed`, and
// comes back empty and FAILED. Tests that need a lookup that SUCCEEDS (deleted
// rows, malformed coverage) prime one-shot row reads over the same mock. Every
// OTHER test in this file stays on the branches that take no IO at all, so the
// mock costs them nothing.
vi.mock("@/server/db", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/server/db")>();
  return {
    ...actual,
    db: vi.fn(() => {
      throw new Error("simulated wardrobe load failure");
    }),
  };
});

import { db } from "@/server/db";
import { toWornInputs, wardrobeOutfitText, type AvatarWardrobeItem } from "../images";
import { garmentWardrobeItem, playerWornIds, resolveChatWardrobe, resolvePlayerWardrobe } from "./chat-wardrobe";

/**
 * The seeded/unseeded rule. The pure half of the
 * player's wardrobe: `resolvePlayerWardrobe` needs a database, but the decision that
 * actually matters — *what is the player wearing right now* — is this function, and it
 * is shared by the read path and the archivist's fold so the two can't disagree.
 */
describe("playerWornIds", () => {
  const persona = personaProfileSchema.parse({
    outfits: [
      { id: "everyday", name: "Everyday", items: ["shirt", "jeans"] },
      { id: "formal", name: "Formal", items: ["suit"] },
    ],
  });
  const state = (over: Partial<ReturnType<typeof emptyChatPlayerState>> = {}) => ({
    ...emptyChatPlayerState(),
    ...over,
  });

  it("wears the persona's default preset before anything has changed the wardrobe", () => {
    // The whole point of `seeded`: an unseeded chat must not read as naked.
    expect(playerWornIds(state(), persona)).toEqual(["shirt", "jeans"]);
  });

  it("honours a named preset while still unseeded", () => {
    expect(playerWornIds(state({ outfitPresetId: "formal" }), persona)).toEqual(["suit"]);
  });

  it("an unknown preset id falls back to the default preset, never to naked", () => {
    expect(playerWornIds(state({ outfitPresetId: "no-such-preset" }), persona)).toEqual(["shirt", "jeans"]);
  });

  it("once seeded, the stored list is the truth", () => {
    expect(playerWornIds(state({ seeded: true, wornItemIds: ["jeans"] }), persona)).toEqual(["jeans"]);
  });

  // The distinction the flag exists for: the same empty list, two opposite meanings.
  it("distinguishes not-dressed-yet from stripped", () => {
    expect(playerWornIds(state({ seeded: false, wornItemIds: [] }), persona)).toEqual(["shirt", "jeans"]);
    expect(playerWornIds(state({ seeded: true, wornItemIds: [] }), persona)).toEqual([]);
  });

  it("is empty with no persona — nobody to dress", () => {
    expect(playerWornIds(state(), undefined)).toEqual([]);
    expect(playerWornIds(state({ seeded: true, wornItemIds: ["shirt"] }), undefined)).toEqual(["shirt"]);
  });

  it("is empty when the persona has no wardrobe authored (unknown, and the caller reads it as covered)", () => {
    expect(playerWornIds(state(), personaProfileSchema.parse({}))).toEqual([]);
  });

  it("does not alias the persona's preset array (a later equip must not mutate the persona)", () => {
    const ids = playerWornIds(state(), persona);
    ids.push("hat");
    expect(persona.outfits[0]?.items).toEqual(["shirt", "jeans"]);
  });
});

describe("only a known equipped set determines exposure", () => {
  const ACTOR = garmentActorForCharacter("alice");
  const profile = emptyCharacterProfile();
  const seeds = new Map<string, GarmentSeed>([
    ["shirt", { definitionId: "shirt", name: "shirt", categoryId: "top", coverage: ["chest"] }],
  ]);
  let ids = 0;
  const modelledStore = (worn: readonly string[]): ChatGarmentStore =>
    syncWornGarments({
      store: syncWornGarments({
        store: emptyChatGarmentStore(),
        actorId: ACTOR,
        wornDefinitionIds: ["shirt"],
        seeds,
        mintId: () => `g${++ids}`,
        atMinutes: 0,
      }),
      actorId: ACTOR,
      wornDefinitionIds: worn,
      seeds,
      mintId: () => `g${++ids}`,
      atMinutes: 1,
    });

  it("ignores a legacy flag and does not treat unresolved prose as a known empty outfit", async () => {
    const unknown = await resolveChatWardrobe(
      { wornItemIds: [], outfit: "a borrowed hoodie", outfitExposed: true }, "owner", profile,
    );
    expect(unknown.exposure).toEqual(FULLY_COVERED);
    expect(unknown.sceneWardrobe).toEqual({ status: "unavailable" });
    expect(unknown.garments).toBe("");
    expect(unknown.worn).toBeUndefined();
    const empty = await resolveChatWardrobe({ wornItemIds: [], wardrobeKnown: true }, "owner", profile);
    expect(empty.sceneWardrobe).toEqual({ status: "known", description: "" });
    expect(empty.worn).toEqual([]);
  });

  it("a MODELLED actor wearing nothing reads as stripped, whatever the flag says", async () => {
    const resolved = await resolveChatWardrobe(
      { wornItemIds: [], outfit: "", outfitExposed: false, garments: modelledStore([]), garmentActorId: ACTOR },
      "owner",
      profile,
    );
    expect(resolved.exposed).toBe(true);
    expect(resolved.exposure).not.toEqual(FULLY_COVERED);
  });

  it("a seeded store with no instances for THIS actor leaves them unmodelled", async () => {
    // The store-wide `seeded` flag is not per-actor: a roster member the
    // migration never touched must keep the legacy read.
    const elsewhere = modelledStore(["shirt"]);
    const resolved = await resolveChatWardrobe(
      {
        wornItemIds: [],
        outfit: "",
        outfitExposed: false,
        garments: elsewhere,
        garmentActorId: garmentActorForCharacter("never-seen"),
      },
      "owner",
      profile,
    );
    expect(resolved.exposed).toBe(false);
    expect(resolved.exposure).toEqual(FULLY_COVERED);
  });

  it("the player's modelled-but-empty wardrobe reads as stripped too", async () => {
    const store = syncWornGarments({
      store: syncWornGarments({
        store: emptyChatGarmentStore(),
        actorId: "player",
        wornDefinitionIds: ["shirt"],
        seeds,
        mintId: () => `p${++ids}`,
        atMinutes: 0,
      }),
      actorId: "player",
      wornDefinitionIds: [],
      seeds,
      mintId: () => `p${++ids}`,
      atMinutes: 1,
    });
    const resolved = await resolvePlayerWardrobe(emptyChatPlayerState(), "owner", undefined, undefined, store);
    expect(resolved.wornItemIds).toEqual([]);
    expect(resolved.exposure).not.toEqual(FULLY_COVERED);
  });
});

describe("a wardrobe that failed to load keeps the covered default", () => {
  const profile = emptyCharacterProfile();
  /** One successful item-rows read, over the file's default always-throwing db. */
  const itemRows = (rows: ReadonlyArray<Record<string, unknown>>) =>
    vi.mocked(db).mockImplementationOnce(
      () =>
        ({
          select: () => ({ from: () => ({ where: () => Promise.resolve(rows) }) }),
        }) as unknown as ReturnType<typeof db>,
    );

  it("the character's overlay cannot bare what the unloadable items covered", async () => {
    const sink = new DiagnosticCollector();
    const resolved = await resolveChatWardrobe(
      { wornItemIds: ["def_vanished"], outfit: "a borrowed hoodie", outfitExposed: false },
      "owner",
      profile,
      sink,
    );
    expect(resolved.exposure).toEqual(FULLY_COVERED);
    expect(resolved.exposed).toBe(false);
    // A THROWN load marks the resolve, so the look lane skips minting from it.
    expect(resolved.unreliable).toBe(true);
    // The load reports the degradation itself, so the gate stays silent — one
    // diagnostic for one failure.
    expect(sink.items.map((item) => item.code)).toContain("images.avatar.outfit_load_failed");

  });

  it("does not describe surviving equipped layers when a legacy worn item is missing", async () => {
    const shirt = {
      id: "def_shirt", name: "silk shirt", description: null,
      definition: { coverage: ["chest"], opacity: "opaque", layer: 0 }, updatedAt: new Date(0),
    };
    itemRows([shirt]);
    const partial = await resolveChatWardrobe(
      { wornItemIds: [shirt.id, "missing_outer_layer"], outfit: "", outfitExposed: false },
      "owner",
      profile,
    );
    expect(partial.visibleEquipped).toBeUndefined();
    expect(partial.sceneWardrobe).toEqual({ status: "unavailable" });
    expect(partial.exposure).toEqual(FULLY_COVERED);
    itemRows([shirt]);
    const complete = await resolveChatWardrobe(
      { wornItemIds: [shirt.id], outfit: "a wool coat and snow boots", outfitExposed: true },
      "owner",
      profile,
    );
    expect(complete.visibleEquipped).toContain("silk shirt");
    expect(complete.garments).not.toContain("snow boots");
    expect(complete.exposure.feet).toBe("bare");
  });

  it("the player's overlay cannot either", async () => {
    // Seeded with a worn list that resolves to nothing: a persona whose items
    // failed to load stays dressed. `seeded` alone would read as stripped only
    // with a genuinely EMPTY list, which is the neighbouring guard.
    const resolved = await resolvePlayerWardrobe(
      { ...emptyChatPlayerState(), seeded: true, wornItemIds: ["def_vanished"], overlay: "a borrowed hoodie" },
      "owner",
      personaProfileSchema.parse({}),
    );
    expect(resolved.exposure).toEqual(FULLY_COVERED);
    expect(resolved.wornItemIds).toEqual([]);
    expect(resolved.unreliable).toBe(true);
  });

  it("a stale manual exposure flag cannot undress a structured wardrobe whose load failed", async () => {
    // The healthy structured path ignores `outfitExposed` entirely — a DB blip
    // lands on the fallback path, where the flag used to speak and resurrect an
    // author/model coverage bypass over items that are still worn. The flag may
    // only answer on the genuinely free-text path (the legacy-flag test above).
    const resolved = await resolveChatWardrobe(
      { wornItemIds: ["def_vanished"], outfit: "", outfitExposed: true },
      "owner",
      profile,
    );
    expect(resolved.exposure).toEqual(FULLY_COVERED);
    expect(resolved.exposed).toBe(false);
    expect(resolved.unreliable).toBe(true);
  });

  it("a partially-readable persisted worn list cannot establish exposure — survivors read covered and marked", async () => {
    // The parse kept the shirt and `seeded` but recorded the drop
    // (`wornItemIdsIncomplete`, chat-player-state.ts): the dropped element may
    // have been the pants, so the surviving shirt must not become the COMPLETE
    // wardrobe — every region it misses would read bare off corrupt data. The
    // survivors keep the phrase; exposure degrades to covered, `worn` is
    // withheld so contact/affordance reads fail closed, and the resolve is
    // marked so the mint consumers skip it. The shirt's own row parses FINE —
    // the degrade comes from the incompleteness, not from its coverage.
    itemRows([
      { id: "def_shirt", name: "silk shirt", description: null, definition: { coverage: ["chest"] }, updatedAt: new Date(0) },
    ]);
    const resolved = await resolvePlayerWardrobe(
      chatPlayerStateSchema.parse({ seeded: true, wornItemIds: ["def_shirt", 42] }),
      "owner",
      personaProfileSchema.parse({}),
    );
    expect(resolved.exposure).toEqual(FULLY_COVERED);
    expect(resolved.unreliable).toBe(true);
    expect(resolved.worn).toBeUndefined();
    expect(resolved.garments).toContain("silk shirt");
  });

  it("deleted rows degrade the same way but stay RELIABLE — the look lane may mint from them", async () => {
    // A load that SUCCEEDED over rows that no longer exist is permanent truth,
    // not degradation: marking it would park the look mint forever. The flag
    // stays gated here too — worn ids mean the wardrobe was never free text.
    itemRows([]);
    const resolved = await resolveChatWardrobe(
      { wornItemIds: ["def_deleted"], outfit: "", outfitExposed: true },
      "owner",
      profile,
    );
    expect(resolved.exposure).toEqual(FULLY_COVERED);
    expect(resolved.unreliable).toBeUndefined();
  });

  it("a worn instance whose blueprint dangles reads covered and marks the resolve — never bare", async () => {
    // The modelled arm of the same failure class: a corrupted or over-capped
    // blueprint map leaves the worn instance pointing at nothing, and its `[]`
    // effective coverage would read exactly the regions the garment covers as
    // BARE — a fully dressed actor rendered nude off one bad store row.
    const ACTOR = garmentActorForCharacter("wren");
    const seeds = new Map<string, GarmentSeed>([
      ["def_shirt", { definitionId: "def_shirt", name: "linen shirt", categoryId: "top", coverage: ["chest"] }],
    ]);
    let ids = 0;
    const intact = syncWornGarments({
      store: emptyChatGarmentStore(),
      actorId: ACTOR,
      wornDefinitionIds: ["def_shirt"],
      seeds,
      mintId: () => `g${++ids}`,
      atMinutes: 0,
    });
    const sink = new DiagnosticCollector();
    const resolved = await resolveChatWardrobe(
      { wornItemIds: [], outfit: "", outfitExposed: false, garments: { ...intact, blueprints: {} }, garmentActorId: ACTOR },
      "owner",
      profile,
      sink,
    );
    expect(resolved.exposure).toEqual(FULLY_COVERED);
    expect(resolved.unreliable).toBe(true);
    expect(resolved.worn).toBeUndefined();
    expect(sink.items.map((item) => item.code)).toContain("chat_garments.blueprint_unreliable");
    // The control: the intact store answers from its real coverage, unmarked.
    itemRows([
      { id: "def_shirt", name: "linen shirt", description: "", definition: { coverage: ["chest"] }, updatedAt: new Date(0) },
    ]);
    const healthy = await resolveChatWardrobe(
      { wornItemIds: [], outfit: "", outfitExposed: false, garments: intact, garmentActorId: ACTOR },
      "owner",
      profile,
    );
    expect(healthy.unreliable).toBeUndefined();
    expect(healthy.exposure.torso).toBe("covered");
  });

  it("an unreadable coverage column reads covered and marks the resolve — never bare", async () => {
    // The row LOADS (its name is fine) but the coverage column is garbage, which
    // the loader blanks to []. Computing exposure from that would read exactly
    // the regions the shirt covers as bare; unknown is covered instead, the
    // resolve is marked so the look lane skips minting, and `worn` is withheld
    // so the affordance/contact reads fail closed rather than finding bare skin.
    itemRows([
      { id: "def_shirt", name: "silk shirt", description: null, definition: { coverage: "chest" }, updatedAt: new Date(0) },
    ]);
    const sink = new DiagnosticCollector();
    const resolved = await resolveChatWardrobe(
      { wornItemIds: ["def_shirt"], outfit: "", outfitExposed: false },
      "owner",
      profile,
      sink,
    );
    expect(resolved.exposure).toEqual(FULLY_COVERED);
    expect(resolved.unreliable).toBe(true);
    expect(resolved.worn).toBeUndefined();
    expect(resolved.garments).toContain("silk shirt");
    expect(sink.items.map((item) => item.code)).toContain("images.avatar.coverage_unreadable");
  });
});

/**
 * ONE shared derived wardrobe and observation read.
 *
 * The garment store owns presentation-aware per-part coverage; the library
 * definition owns phrasing and the layer/opacity occlusion semantics. Everything
 * downstream — the narrator's garment phrase, the exposure gate, and the image
 * prompt — then resolves from the SAME `toWornInputs` rows, so no surface can say
 * "bare" while another says "covered".
 *
 * Pure: `garmentWardrobeItem` and the renderers take no IO. The database half of
 * this seam is the integration test.
 */
describe("the presentation-aware wardrobe read", () => {
  const definition = (id: string, name: string, coverage: readonly string[], layer: 0 | 1 | 2 | 3): AvatarWardrobeItem => ({
    id,
    name,
    coverage,
    layer,
    opacity: "opaque",
  });

  const SHIRT_DEF = definition("def_shirt", "linen shirt", ["shoulders", "chest", "back", "waist", "upper_arms", "forearms", "wrists"], 3);
  const TEE_DEF = definition("def_tee", "white tee", ["shoulders", "chest", "back", "waist", "upper_arms"], 1);

  const blueprintFor = (item: AvatarWardrobeItem, categoryId: string): GarmentBlueprint =>
    garmentBlueprintForSeed({
      definitionId: item.id ?? "",
      name: item.name,
      categoryId,
      coverage: item.coverage,
      materialProfileId: "woven_cotton_linen",
    });

  const SHIRT_BLUEPRINT = blueprintFor(SHIRT_DEF, "outerwear");
  const TEE_BLUEPRINT = blueprintFor(TEE_DEF, "top");

  const instance = (id: string, blueprint: GarmentBlueprint, definitionId: string): GarmentInstanceState => ({
    id,
    blueprintHash: garmentBlueprintHash(blueprint),
    definitionId,
    name: definitionId,
    locus: { kind: "worn", actorId: "c:alice" },
    presentation: emptyGarmentPresentationState(),
    condition: pristineGarmentConditionState(),
    lastChange: { kind: "mint", atMinutes: 0 },
  });

  /** The store the chat holds: the shirt over the tee, both worn. */
  function dressed(): ChatGarmentStore {
    return {
      seeded: true,
      blueprints: {
        [garmentBlueprintHash(SHIRT_BLUEPRINT)]: SHIRT_BLUEPRINT,
        [garmentBlueprintHash(TEE_BLUEPRINT)]: TEE_BLUEPRINT,
      },
      instances: [instance("g_shirt", SHIRT_BLUEPRINT, "def_shirt"), instance("g_tee", TEE_BLUEPRINT, "def_tee")],
      cues: emptyGarmentCueState(),
      coverage: {},
    };
  }

  /** What the read seam builds: one wardrobe item per worn instance. */
  function itemsOf(store: ChatGarmentStore): AvatarWardrobeItem[] {
    const byDefinition = new Map([
      ["def_shirt", SHIRT_DEF],
      ["def_tee", TEE_DEF],
    ]);
    const blueprints: Record<string, GarmentBlueprint> = store.blueprints;
    return store.instances.map((worn) =>
      garmentWardrobeItem(
        worn,
        blueprints[worn.blueprintHash] ?? SHIRT_BLUEPRINT,
        byDefinition.get(worn.definitionId ?? ""),
      ),
    );
  }

  const open = (store: ChatGarmentStore, indexes: readonly number[]) =>
    applyGarmentOperations(
      store,
      [
        {
          kind: "set_closure",
          garmentId: "g_shirt",
          partId: "front_panel",
          state: { kind: "fastener_series", openFastenerIndexes: [...indexes] },
        },
      ],
      { atMinutes: 5 },
    ).store;

  it("keys the resolver on real instance ids and part ids — never on a position", () => {
    const inputs = toWornInputs(itemsOf(dressed()));
    expect(inputs.every((row) => row.garmentId === "g_shirt" || row.garmentId === "g_tee")).toBe(true);
    expect(inputs.some((row) => row.instanceId === "g_shirt:front_panel")).toBe(true);
    // One garment, several rows — the thing the old index-as-id scheme could not do.
    expect(inputs.filter((row) => row.garmentId === "g_shirt").length).toBeGreaterThan(1);
  });

  it("a closed shirt hides the tee, and the torso reads covered", () => {
    const items = itemsOf(dressed());
    const phrase = wardrobeOutfitText(items);
    expect(phrase).toContain("linen shirt");
    expect(phrase).not.toContain("white tee");
    expect(exposedRegions(toWornInputs(items)).torso).toBe("covered");
  });

  it("an OPEN shirt over a tee exposes the TEE, not skin", () => {
    // Four of the outerwear template's five fasteners is 0.8 — past both closure
    // thresholds, so the shirt's own front panel stops covering chest and waist.
    const items = itemsOf(open(dressed(), [0, 1, 2, 3]));
    const shirt = items.find((item) => item.garmentId === "g_shirt");
    expect(shirt?.coverage).not.toContain("chest");
    // The tee is now the outermost cover at the chest, so it becomes sayable…
    const rolled = resolveGarmentVisibility(toWornInputs(items));
    expect(rolled.get("g_tee")).toBe("visible");
    expect(wardrobeOutfitText(items)).toContain("white tee");
    // …and BOTH surfaces agree the torso is still covered — one shared read.
    expect(exposedRegions(toWornInputs(items)).torso).toBe("covered");
  });

  it("an open shirt with nothing under it does bare the torso", () => {
    const store = open(dressed(), [0, 1, 2, 3]);
    const shirtOnly = { ...store, instances: store.instances.filter((worn) => worn.id === "g_shirt") };
    const items = itemsOf(shirtOnly);
    expect(exposedRegions(toWornInputs(items)).torso).toBe("bare");
    // The shirt is still worn and still sayable — an open placket is not a doff.
    expect(wardrobeOutfitText(items)).toContain("linen shirt");
    expect(items[0]?.coverage).toContain("back");
  });

  it("two open buttons change nothing — the tee stays hidden", () => {
    const items = itemsOf(open(dressed(), [0, 1]));
    expect(items.find((item) => item.garmentId === "g_shirt")?.coverage).toContain("chest");
    expect(wardrobeOutfitText(items)).not.toContain("white tee");
    expect(exposedRegions(toWornInputs(items)).torso).toBe("covered");
  });

  it("carries the worn definition id through, so the look key still resolves", () => {
    expect(itemsOf(dressed()).map((item) => item.id)).toEqual(["def_shirt", "def_tee"]);
  });

  it("carries the definition's hair-occlusion band onto every per-part row of a worn instance", () => {
    // The chat resolve reads the band off these rows; an instance read that
    // lost the definition's band, or a per-part expansion that dropped it,
    // would read a worn hijab as showing hair.
    const HIJAB_DEF: AvatarWardrobeItem = { ...definition("def_hijab", "hijab", ["hair", "ears"], 2), hairOcclusion: "full" };
    const blueprint = blueprintFor(HIJAB_DEF, "headwear");
    const rows = toWornInputs([garmentWardrobeItem(instance("g_hijab", blueprint, "def_hijab"), blueprint, HIJAB_DEF)]);
    expect(rows.length).toBeGreaterThan(0);
    expect(rows.every((row) => row.hairOcclusion === "full")).toBe(true);
  });

  it("an orphaned instance reads its mint-time band, and a live definition's band beats it", () => {
    // Falsified against the definition-less fallback `{ name, coverage: [] }`:
    // a worn hijab whose library row was deleted kept its phrase and coverage
    // but read `none`, showing hair to the narrator, the image and the
    // affordance read. The other arm guards the item editor: a live definition
    // whose band was cleared to `none` must not be overruled by the instance's
    // stale `full` — presence of the definition decides, never a `??` chain.
    const HIJAB_DEF = definition("def_hijab", "hijab", ["hair", "ears"], 2);
    const blueprint = blueprintFor(HIJAB_DEF, "headwear");
    const minted: GarmentInstanceState = { ...instance("g_hijab", blueprint, "def_hijab"), hairOcclusion: "full" };
    const orphaned = toWornInputs([garmentWardrobeItem(minted, blueprint, undefined)]);
    expect(orphaned.length).toBeGreaterThan(0);
    expect(orphaned.every((row) => row.hairOcclusion === "full")).toBe(true);
    const live = toWornInputs([garmentWardrobeItem(minted, blueprint, HIJAB_DEF)]);
    expect(live.every((row) => row.hairOcclusion === undefined)).toBe(true);
  });
});
