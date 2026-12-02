import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { emptyChatPlayerState, type ChatPlayerState } from "@/contracts/players/chat-player-state";
import { personaProfileSchema, type PersonaProfile } from "@/contracts/players/persona-profile";
import type { ChatArchivist } from "@/contracts/turns/chat-archivist";
import { switchScenePlace } from "@/contracts/turns/chat-scene-memory";
import { seedChatScenario } from "./chat-state";

/**
 * Chat wardrobe parity: the continuity leg proposes a
 * garment-level change; `finalizeChatState` folds it into the structured `wornItemIds`
 * against the loaded worn items + wardrobe pool, and the pre-exchange snapshot preserves the
 * prior worn list so "another take" rolls it back. Drives `finalizeChatState` directly with
 * a mocked extraction (AI_FAKE would degrade it), following chat-memory-failure.int.test.ts.
 *
 */

// Mocking at the merge seam keeps this test about
// the WARDROBE fold, not the leg composition.
const mock = vi.hoisted(() => ({ archivist: { value: null as ChatArchivist | null, degraded: false } }));

vi.mock("./chat-memory", async () => {
  const { chatMemoryMockModule } = await import("../test-support/chat-archivist-mock");
  return chatMemoryMockModule(mock);
});

import { loadPreExchangeState } from "./chat-state/snapshots";
import {
  bareGarment,
  dropChatFixture,
  emptyChatFixture,
  GARMENT_SEEDS,
  itemId,
  newChat,
  probeIntegrationDb,
  seedChatFixture,
  settleChatExchange,
  withOutfit,
  withPlayerOutfit,
  type ChatFixture,
  type ChatSeat,
} from "@/server/test-support";

const ready = await probeIntegrationDb("chat-wardrobe.int.test", "character_chat_state");

let fixture: ChatFixture = emptyChatFixture();
let chat: ChatSeat = { chatId: "", memoryGroupId: "", messageId: "" };

/** These rows deliberately carry NO garment definition — this suite is the free-text bridge. */
const jacket = () => itemId(fixture, "denimJacket");
const tee = () => itemId(fixture, "whiteCottonTee");
const cardigan = () => itemId(fixture, "greyWoolCardigan");
/** SINGULAR on purpose: the matrix's plural-canonicalization row describes it as "boots". */
const boot = () => itemId(fixture, "leatherBoot");
/** The PLAYER persona's wardrobe (same owner — items are owner-scoped, not character-scoped). */
const shirt = () => itemId(fixture, "cottonShirt");
const wool = () => itemId(fixture, "woolCardigan");

/** One exchange's text — what a proposal's `changeEvidence` is validated against. */
interface Exchange {
  player: string;
  assistant: string;
}

/** An assistant line that states the change, with the fixture's default player line. */
function narrated(assistant: string): Exchange {
  return { player: "Hi", assistant };
}

beforeAll(async () => {
  if (!ready) return;
  fixture = await seedChatFixture({
    slug: "chat-wardrobe-int",
    userName: "Wardrobe Int",
    garments: [
      bareGarment(GARMENT_SEEDS.denimJacket),
      bareGarment(GARMENT_SEEDS.whiteCottonTee),
      bareGarment(GARMENT_SEEDS.greyWoolCardigan),
      bareGarment(GARMENT_SEEDS.cottonShirt),
      bareGarment(GARMENT_SEEDS.woolCardigan),
      { slug: "leatherBoot", name: "leather boot" },
    ],
    // The default preset holds jacket + tee (the seeded worn list); the cardigan is in the
    // wardrobe pool but not worn (an add-candidate). The boot stays OUT of every preset so
    // it never enters the add-pool the addition case asserts against.
    outfits: [
      { id: "everyday", name: "Everyday", items: ["denimJacket", "whiteCottonTee"] },
      { id: "cozy", name: "Cozy", items: ["greyWoolCardigan"] },
    ],
  });
  chat = await newChat(fixture);
});

afterAll(async () => {
  await dropChatFixture(fixture);
});

/**
 * Run one finalize with the given pre-exchange worn list and archivist outfit proposal.
 * `exchange` is what a proposal's `changeEvidence` must quote; omitted ⇒ the fixture's
 * default "Hi" / "Hello.", which no evidence string in this suite appears in.
 */
function namedRoomScenario() {
  const scenario = seedChatScenario(fixture.profile);
  return { ...scenario, sceneMemory: switchScenePlace(scenario.sceneMemory, "the study") };
}

async function runFinalize(
  preWorn: readonly string[],
  outfit: Partial<ChatArchivist["outfit"]>,
  exchange?: Exchange,
) {
  mock.archivist = { value: withOutfit(outfit), degraded: false };
  return settleChatExchange(fixture, {
    chat,
    wornItemIds: preWorn,
    scenario: namedRoomScenario(),
    preExchangeScenario: null,
    ...(exchange === undefined ? {} : { exchange }),
  });
}

describe.runIf(ready)("finalizeChatState — archivist-proposed garment changes (chat-wardrobe-parity rung 2)", () => {
  it("removes a matched worn garment from the structured worn list", async () => {
    const { state } = await runFinalize([jacket(), tee()], { removed: ["her denim jacket"] });
    expect(state?.wornItemIds).toEqual([tee()]);
  });

  it("adds a matched pool garment's id to the worn list", async () => {
    const { state } = await runFinalize([tee()], { added: ["a wool cardigan"] });
    expect(state?.wornItemIds).toEqual([tee(), cardigan()]);
  });

  it("ignores unmatched additions and a whole look even when the model quotes a change", async () => {
    const line = "She pulls on a borrowed hoodie.";
    const { state, sink } = await runFinalize([tee()], {
      description: "a borrowed hoodie", changeEvidence: line, added: ["a borrowed hoodie"], exposed: true,
    }, narrated(line));
    expect(state?.wornItemIds).toEqual([tee()]);
    expect(state?.outfit).toBe("");
    expect(state?.outfitExposed).toBe(false);
    expect(sink.items.some((item) => item.code === "chat_wardrobe.add_unmatched")).toBe(true);
  });

  it("applies a named preset only with evidence of that character changing", async () => {
    const noEvidence = await runFinalize([jacket(), tee()], { description: "Cozy" });
    expect(noEvidence.state?.wornItemIds).toEqual([jacket(), tee()]);
    const line = "She changes into her cozy clothes.";
    const { state } = await runFinalize([jacket(), tee()], { description: "Cozy", changeEvidence: line }, narrated(line));
    expect(state?.wornItemIds).toEqual([cardigan()]);
    expect(state?.outfitPresetId).toBe("cozy");
  });

  it("the pre-exchange snapshot preserves the prior worn list for rollback", async () => {
    // The post-exchange state dropped the jacket…
    const { state } = await runFinalize([jacket(), tee()], { removed: ["her denim jacket"] });
    expect(state?.wornItemIds).toEqual([tee()]);
    // …but "another take" rolls back to the pre-exchange worn list.
    const rollback = await loadPreExchangeState(chat.chatId, fixture.characterId);
    expect(rollback.found).toBe(true);
    expect(rollback.state?.wornItemIds).toEqual([jacket(), tee()]);
  });
});

/** A persona whose one preset (the implicit default) holds exactly these worn items. */
function persona(items: readonly string[]): PersonaProfile {
  return personaProfileSchema.parse({ outfits: [{ id: "everyday", name: "Everyday", items }] });
}

/** Run one finalize with the player's pre-exchange state and an archivist PLAYER-outfit proposal. */
async function runPlayerFinalize(
  wardrobe: readonly string[],
  playerState: Partial<ChatPlayerState>,
  playerOutfit: Partial<ChatArchivist["playerOutfit"]>,
  exchange?: Exchange,
) {
  mock.archivist = { value: withPlayerOutfit(playerOutfit), degraded: false };
  return settleChatExchange(fixture, {
    chat,
    playerPersona: persona(wardrobe),
    playerState: { ...emptyChatPlayerState(), ...playerState },
    scenario: namedRoomScenario(),
    preExchangeScenario: null,
    ...(exchange === undefined ? {} : { exchange }),
  });
}

describe.runIf(ready)("finalizeChatState — the PLAYER's outfit fold (persona-library slice 8)", () => {
  it("keeps the player’s equipped items when a narrated outfit has no matching records", async () => {
    const line = "I pull on a borrowed hoodie.";
    const { scenario } = await runPlayerFinalize([shirt()], {}, {
      description: "a borrowed hoodie", changeEvidence: line, added: ["a borrowed hoodie"],
    }, { player: line, assistant: "She nods." });
    expect(scenario?.playerState.wornItemIds).toEqual([shirt()]);
    expect(scenario?.playerState.overlay).toBe("");
  });

  it("a removal delta applies with no evidence — the player's deltas are authoritative too", async () => {
    // Matrix row (g), player side.
    const { scenario } = await runPlayerFinalize([shirt(), boot()], {}, { removed: ["your leather boots"] });
    expect(scenario?.playerState.wornItemIds).toEqual([shirt()]);
  });

  it("an addition delta still pulls its match out of the persona's own wardrobe", async () => {
    // Matrix row (h), player side: the delta path, unchanged by the gate.
    const { scenario } = await runPlayerFinalize([shirt(), wool()], { seeded: true, wornItemIds: [shirt()] }, {
      added: ["a wool cardigan"],
    });
    expect(scenario?.playerState.wornItemIds).toEqual([shirt(), wool()]);
  });

  it("an evidenced preset swap seeds the persona’s item-backed preset", async () => {
    const line = "I change into my everyday clothes.";
    const { scenario } = await runPlayerFinalize([shirt()], { seeded: true, wornItemIds: [wool()] }, {
      description: "Everyday", changeEvidence: line,
    }, { player: line, assistant: "She waits." });
    expect(scenario?.playerState.wornItemIds).toEqual([shirt()]);
    expect(scenario?.playerState.outfitPresetId).toBe("everyday");
  });
});
