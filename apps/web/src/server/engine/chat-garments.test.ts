import { describe, expect, it, vi } from "vitest";
import {
  DiagnosticCollector,
  emptyChatGarmentStore,
  emptyGarmentPresentationState,
  garmentActorForCharacter,
  garmentBlueprintForSeed,
  garmentBlueprintHash,
  pristineGarmentConditionState,
  GARMENT_DEGREE_BAND_VALUES,
  GARMENT_PLAYER_ACTOR,
  GARMENT_UNIT_ONE,
  wornGarmentInstances,
  type ChatGarmentStore,
  type GarmentBlueprint,
  type GarmentConditionState,
  type GarmentInstanceState,
  type GarmentLocus,
  type GarmentPresentationState,
} from "@/contracts";
// Default-throwing db: `syncChatGarments`'s definition load degrades to a FAILED
// load, the shape the reconcile tests below exercise. Every other test in this
// file is pure and never reaches IO, so the mock costs them nothing.
vi.mock("@/server/db", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/server/db")>();
  return {
    ...actual,
    db: vi.fn(() => {
      throw new Error("simulated definition load failure");
    }),
  };
});

import { db } from "@/server/db";
import { expectDiagnostic } from "@/test/diagnostics";
import {
  buildChatGarmentNarration,
  chatGarmentLookChanged,
  chatGarmentLookKey,
  chatGarmentNarrationActors,
  garmentReadoutsFor,
  syncChatGarments,
} from "./chat-garments";

/**
 * The garment-cue assembly: the store in, a digest +
 * ≤2 repeat-gated cues + per-scene notes out, and the pre/post key comparison.
 *
 * Pure — every read integrates lazily and nothing is written back, so building a
 * prompt can never dry a garment. The database half (rollback, the enqueue) is
 * `chat-garment-cues.int.test.ts`.
 */

const CHARACTER_ID = "char_wren";
const ACTOR = garmentActorForCharacter(CHARACTER_ID);

const SHIRT = garmentBlueprintForSeed({
  definitionId: "def_shirt",
  name: "linen shirt",
  categoryId: "top",
  coverage: ["shoulders", "chest", "back", "waist", "upper_arms"],
  materialProfileId: "woven_cotton_linen",
});
const JEANS = garmentBlueprintForSeed({
  definitionId: "def_jeans",
  name: "dark jeans",
  categoryId: "pants",
  coverage: ["pelvis", "thighs", "calves", "ankles"],
  materialProfileId: "denim",
});

function instance(input: {
  id: string;
  name: string;
  blueprint: GarmentBlueprint;
  locus?: GarmentLocus;
  presentation?: Partial<GarmentPresentationState>;
  condition?: Partial<GarmentConditionState>;
}): GarmentInstanceState {
  return {
    id: input.id,
    blueprintHash: garmentBlueprintHash(input.blueprint),
    name: input.name,
    locus: input.locus ?? { kind: "worn", actorId: ACTOR },
    presentation: { ...emptyGarmentPresentationState(), ...input.presentation },
    condition: { ...pristineGarmentConditionState(), ...input.condition },
    lastChange: { kind: "mint", atMinutes: 0 },
  };
}

function storeOf(instances: readonly GarmentInstanceState[], cues?: ChatGarmentStore["cues"]): ChatGarmentStore {
  return {
    ...emptyChatGarmentStore(),
    seeded: true,
    blueprints: {
      [garmentBlueprintHash(SHIRT)]: SHIRT,
      [garmentBlueprintHash(JEANS)]: JEANS,
    },
    instances: [...instances],
    ...(cues ? { cues } : {}),
  };
}

const actors = () => chatGarmentNarrationActors({ characterId: CHARACTER_ID, characterName: "Wren", playerName: "Sam" });

describe("buildChatGarmentNarration", () => {
  it("renders the digest, the located garment, and no cue for a wardrobe that has not moved", () => {
    const store = storeOf([
      instance({ id: "g_shirt", name: "linen shirt", blueprint: SHIRT }),
      instance({
        id: "g_jacket",
        name: "denim jacket",
        blueprint: SHIRT,
        locus: { kind: "scene", placeName: "the study", anchor: "over the desk chair" },
      }),
    ]);
    const narration = buildChatGarmentNarration({ store, actors: actors(), atMinutes: 40, placeName: "the study" });
    expect(narration.digest).toContain("- Wren: linen shirt: untucked");
    expect(narration.digest).toContain("- Left in the study: denim jacket — over the desk chair");
    // Nothing but the resting tuck, which is authority and never attention.
    expect(narration.cues).toEqual([]);
  });

  it("keeps a third actor's garments out of scope — a roster member is in the store, not in the narration (#298)", () => {
    const MEMBER = garmentActorForCharacter("char_mara");
    const store = storeOf([
      instance({ id: "g_shirt", name: "linen shirt", blueprint: SHIRT }),
      // A present ensemble member's own wardrobe, materialized into the SAME
      // chat-wide store by the shared continuity leg. Before #298 no third
      // actor could exist here at all, so `buildChatGarmentNarration`'s
      // actor-scoping was never exercised by anything — the invariant was true
      // only because nothing could violate it.
      instance({ id: "g_scarf", name: "green scarf", blueprint: SHIRT, locus: { kind: "worn", actorId: MEMBER } }),
    ]);
    const narration = buildChatGarmentNarration({ store, actors: actors(), atMinutes: 40, placeName: "the study" });

    expect(narration.digest).toContain("linen shirt");
    // Scope is the primary and the player. A member's garment is neither
    // narrated nor allowed to spend one of the two cue slots…
    expect(narration.digest).not.toContain("green scarf");
    expect(narration.cues.join(" ")).not.toContain("scarf");
    expect(narration.sceneNotes.join(" ")).not.toContain("scarf");
    // …and it takes no mention history either: persisting cue memory for a
    // garment the narrator never saw would suppress its FIRST real cue later.
    expect(JSON.stringify(narration.nextCues)).not.toContain("g_scarf");
  });

  it("surfaces a change once, then never again while it stands", () => {
    const rolled = storeOf([
      instance({
        id: "g_shirt",
        name: "linen shirt",
        blueprint: SHIRT,
        presentation: { roll: { sleeve_left: GARMENT_DEGREE_BAND_VALUES.substantial } },
      }),
    ]);
    const first = buildChatGarmentNarration({ store: rolled, actors: actors(), atMinutes: 10 });
    expect(first.cues).toEqual(["Wren's linen shirt is rolled back at the left sleeve"]);

    const second = buildChatGarmentNarration({
      store: { ...rolled, cues: first.nextCues },
      actors: actors(),
      atMinutes: 20,
    });
    expect(second.cues).toEqual([]);
    // …and the digest still guards it, so the narrator cannot un-roll the sleeve.
    expect(second.digest).toContain("left sleeve rolled");
  });

  it("speaks about the player in the second person, from the same block", () => {
    const store = storeOf([
      instance({
        id: "g_jeans",
        name: "dark jeans",
        blueprint: JEANS,
        locus: { kind: "worn", actorId: GARMENT_PLAYER_ACTOR },
        condition: {
          deposits: [
            { id: "d1", kind: "mud", partIds: ["cuff_left"], intensity: 7_500, extent: 4_000, freshness: 0, atMinutes: 0 },
          ],
        },
      }),
    ]);
    const narration = buildChatGarmentNarration({ store, actors: actors(), atMinutes: 5 });
    expect(narration.digest).toContain("- Sam: dark jeans: mud on the left cuff");
    expect(narration.cues).toEqual(["mud has dried into the left cuff of your dark jeans"]);
  });

  it("threads the reported bands back into the readout, so a boundary value does not oscillate", () => {
    // 4_600 reads `wet`; 4_200 is below the floor but inside the hysteresis band.
    const wet = storeOf([
      instance({
        id: "g_shirt",
        name: "linen shirt",
        blueprint: SHIRT,
        condition: { base: { wetness: 4_600, cleanliness: GARMENT_UNIT_ONE, crease_load: 0, wear: 0 } },
      }),
    ]);
    const first = buildChatGarmentNarration({ store: wet, actors: actors(), atMinutes: 0 });
    expect(first.nextCues.bands.g_shirt?.wetness).toBe("wet");

    const settling = storeOf(
      [
        instance({
          id: "g_shirt",
          name: "linen shirt",
          blueprint: SHIRT,
          condition: { base: { wetness: 4_200, cleanliness: GARMENT_UNIT_ONE, crease_load: 0, wear: 0 } },
        }),
      ],
      first.nextCues,
    );
    expect(garmentReadoutsFor(settling, ACTOR, 0, settling.cues)[0]?.condition.wetness).toBe("wet");
    // Without the memory the same value would read `damp` — the drift the cue map prevents.
    expect(garmentReadoutsFor(settling, ACTOR, 0)[0]?.condition.wetness).toBe("damp");
    // …and therefore no fresh cue fires: the first exchange already said "wet",
    // and the settling read still says "wet".
    expect(first.cues).toEqual(["Wren's linen shirt is wet through"]);
    expect(buildChatGarmentNarration({ store: settling, actors: actors(), atMinutes: 0 }).cues).toEqual([]);
  });

  it("hands the scene-image prompt the same reads, un-gated by repetition", () => {
    const store = storeOf([
      instance({
        id: "g_shirt",
        name: "linen shirt",
        blueprint: SHIRT,
        condition: { base: { wetness: GARMENT_UNIT_ONE, cleanliness: GARMENT_UNIT_ONE, crease_load: 0, wear: 0 } },
      }),
    ]);
    const first = buildChatGarmentNarration({ store, actors: actors(), atMinutes: 0 });
    const second = buildChatGarmentNarration({ store: { ...store, cues: first.nextCues }, actors: actors(), atMinutes: 30 });
    expect(second.cues).toEqual([]);
    expect(second.sceneNotes).toEqual(["Wren's linen shirt is soaked through"]);
  });
});

/**
 * A FAILED definition load must not reach the mint (docs/resilience.md —
 * degraded defaults over failed turns). Falsified against the old sync: a
 * thrown load produced zero seeds, and `syncWornGarments` then permanently
 * minted coverage-less "garment" instances for the unloadable ids — phantom
 * blueprints that never healed and read the actor bare on every later turn.
 * A load that SUCCEEDS over a genuinely deleted row keeps the unresolved mint:
 * that id will never load, and the projection must stay byte-identical.
 */
describe("syncChatGarments over a degraded definition load", () => {
  it("withholds unloadable ids from the reconcile — nothing minted, warn recorded, retry next pass", async () => {
    const sink = new DiagnosticCollector();
    const store = await syncChatGarments({
      store: emptyChatGarmentStore(),
      ownerId: "owner",
      actors: [{ actorId: ACTOR, wornItemIds: ["def_shirt"] }],
      atMinutes: 0,
      sink,
    });
    // The actor stays unmodelled, so the worn column keeps the id and the next
    // reconcile retries materialization against a healthy load.
    expect(store.instances).toEqual([]);
    expectDiagnostic(sink, "chat_garments.definition_load_failed");
  });

  it("skips the actor wearing a coverage-unreadable id while a clean-set neighbour still mints", async () => {
    // The durable twin of the thrown load: the row loads, its coverage column
    // does not parse, and seeding it would snapshot `[]` coverage into a
    // mint-time blueprint that reads the garment's regions bare forever. The
    // whole ACTOR skips — reconciling their readable remainder alone would
    // establish a partial wardrobe as the store truth (and, once modelled,
    // doff whatever the corrupt id replaced) — while an actor whose set the
    // load read in full still materializes: one bad row never poisons the pass.
    vi.mocked(db).mockImplementationOnce(
      () =>
        ({
          select: () => ({
            from: () => ({
              where: () =>
                Promise.resolve([
                  { id: "def_corrupt", name: "silk shirt", description: null, definition: { coverage: "chest" }, updatedAt: new Date(0) },
                  { id: "def_ok", name: "wool coat", description: null, definition: { coverage: ["chest"] }, updatedAt: new Date(0) },
                ]),
            }),
          }),
        }) as unknown as ReturnType<typeof db>,
    );
    const sink = new DiagnosticCollector();
    const store = await syncChatGarments({
      store: emptyChatGarmentStore(),
      ownerId: "owner",
      actors: [
        { actorId: ACTOR, wornItemIds: ["def_corrupt", "def_ok"] },
        { actorId: GARMENT_PLAYER_ACTOR, wornItemIds: ["def_ok"] },
      ],
      atMinutes: 0,
      sink,
    });
    // The corrupt-set actor stays unmodelled (worn column keeps both ids and
    // retries next pass); the clean-set actor minted from the same load.
    expect(wornGarmentInstances(store, ACTOR)).toEqual([]);
    expect(wornGarmentInstances(store, GARMENT_PLAYER_ACTOR).map((worn) => worn.definitionId)).toEqual(["def_ok"]);
    expectDiagnostic(sink, "chat_garments.coverage_unreadable");
  });

  it("keeps a modelled actor's outfit when the replacement's load fails — a lost change, never a bare body", async () => {
    // Falsified against the pre-fix sync: B's id was withheld but the actor's
    // reconcile still ran on the filtered (now empty) desired list, doffed A
    // as no-longer-desired, and left ZERO worn instances — a modelled-and-empty
    // wardrobe the projection then persisted, which reads STRIPPED (the exact
    // bug class the withhold exists to close, resurfacing through the write
    // path). Skipped, the slice keeps its prior consistent state: A stays worn,
    // the fiction keeps the old outfit until the data heals.
    const dressed = storeOf([
      { ...instance({ id: "g_shirt", name: "linen shirt", blueprint: SHIRT }), definitionId: "def_shirt" },
    ]);
    const sink = new DiagnosticCollector();
    const store = await syncChatGarments({
      store: dressed,
      ownerId: "owner",
      actors: [{ actorId: ACTOR, wornItemIds: ["def_dress"] }],
      atMinutes: 10,
      sink,
    });
    expect(wornGarmentInstances(store, ACTOR).map((worn) => worn.id)).toEqual(["g_shirt"]);
    expect(store.instances).toHaveLength(1);
    expectDiagnostic(sink, "chat_garments.definition_load_failed");
  });

  it("snapshots each definition's resolved hair-occlusion band onto the minted instance", async () => {
    // The orphan read (`garmentWardrobeItem`) has only this snapshot once the
    // library row is deleted; a seed built without it would mint a hijab that
    // shows hair the moment its row goes. Subtype default and item override
    // both land because the loader resolves `hairOcclusionForItem` first.
    const headwear = (id: string, extras: Record<string, unknown>) => ({
      id,
      name: id,
      description: null,
      definition: { coverage: ["hair"], category: "headwear", ...extras },
      updatedAt: new Date(0),
    });
    vi.mocked(db).mockImplementationOnce(
      () =>
        ({
          select: () => ({
            from: () => ({
              where: () =>
                Promise.resolve([
                  headwear("def_hijab", { subtype: "hijab" }),
                  headwear("def_helmet", { subtype: "helmet", hairOcclusion: "full" }),
                  headwear("def_band", { subtype: "headband" }),
                ]),
            }),
          }),
        }) as unknown as ReturnType<typeof db>,
    );
    const store = await syncChatGarments({
      store: emptyChatGarmentStore(),
      ownerId: "owner",
      actors: [{ actorId: ACTOR, wornItemIds: ["def_hijab", "def_helmet", "def_band"] }],
      atMinutes: 0,
      sink: new DiagnosticCollector(),
    });
    expect(wornGarmentInstances(store, ACTOR).map((worn) => [worn.definitionId, worn.hairOcclusion])).toEqual([
      ["def_hijab", "full"],
      ["def_helmet", "full"],
      ["def_band", undefined],
    ]);
  });

  it("does not mint a wearable instance for a deleted definition", async () => {
    vi.mocked(db).mockImplementationOnce(
      () =>
        ({
          select: () => ({ from: () => ({ where: () => Promise.resolve([]) }) }),
        }) as unknown as ReturnType<typeof db>,
    );
    const sink = new DiagnosticCollector();
    const store = await syncChatGarments({
      store: emptyChatGarmentStore(),
      ownerId: "owner",
      actors: [{ actorId: ACTOR, wornItemIds: ["def_gone"] }],
      atMinutes: 0,
      sink,
    });
    expect(store.instances).toEqual([]);
    expect(sink.items.map((item) => item.code)).toContain("chat_garments.definition_missing");
  });
});

describe("OQ8 — the enqueue trigger is a key comparison", () => {
  const dressed = () => storeOf([instance({ id: "g_shirt", name: "linen shirt", blueprint: SHIRT })]);
  const actorIds = [ACTOR, GARMENT_PLAYER_ACTOR];

  it("fires for a structural change", () => {
    const before = dressed();
    const after = storeOf([
      instance({
        id: "g_shirt",
        name: "linen shirt",
        blueprint: SHIRT,
        presentation: { closure: { front_panel: { kind: "fastener_series", openFastenerIndexes: [0, 1, 2, 3] } } },
      }),
    ]);
    expect(chatGarmentLookChanged({ before, after, actorIds })).toBe(true);
  });

  it("fires for a doff — the garment left the worn set", () => {
    const after = storeOf([
      instance({ id: "g_shirt", name: "linen shirt", blueprint: SHIRT, locus: { kind: "wardrobe", ownerId: ACTOR } }),
    ]);
    expect(chatGarmentLookChanged({ before: dressed(), after, actorIds })).toBe(true);
  });

  it("does NOT fire for a damp → dry drift", () => {
    const before = storeOf([
      instance({
        id: "g_shirt",
        name: "linen shirt",
        blueprint: SHIRT,
        condition: { base: { wetness: 2_000, cleanliness: GARMENT_UNIT_ONE, crease_load: 0, wear: 0 } },
      }),
    ]);
    expect(chatGarmentLookChanged({ before, after: dressed(), actorIds })).toBe(false);
  });

  it("does NOT fire for lazy materialization — an unmodelled actor has no look to change", () => {
    expect(
      chatGarmentLookChanged({ before: emptyChatGarmentStore(), after: dressed(), actorIds }),
    ).toBe(false);
    // And an unmodelled actor contributes no key at all, so legacy chats hash as before.
    expect(chatGarmentLookKey(emptyChatGarmentStore(), actorIds)).toBe("");
  });
});
