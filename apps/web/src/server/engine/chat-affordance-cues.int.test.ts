import { eq, sql } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { emptyAffordanceCueState, type AffordanceCueState } from "@/contracts/affordances/core";
import { hairAttributeFixture } from "@/contracts/affordances/domains/hair/fixtures";
import { characterProfileSchema } from "@/contracts/world/profile";
import { DiagnosticCollector } from "@/contracts/diagnostics";
import { chatContinuitySchema, type ChatArchivist } from "@/contracts/turns/chat-archivist";
import { characterChats, db } from "@/server/db";

/** Retired cues stay inspectable but cannot enter live prompts or settlement. */
const captured = vi.hoisted(() => ({ system: "" }));
const mock = vi.hoisted(() => ({ archivist: { value: null as ChatArchivist | null, degraded: false } }));

vi.mock("./chat-memory", async () => {
  const { chatMemoryMockModule } = await import("../test-support/chat-archivist-mock");
  return chatMemoryMockModule(mock);
});

vi.mock("./character-chat", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./character-chat")>();
  return {
    ...actual,
    streamCharacterChat: async function* (input: Parameters<typeof actual.streamCharacterChat>[0]) {
      captured.system = input.system;
      yield "She glances at you and smiles.";
    },
  };
});

import { submitChatMessage } from "@/server/engine";
import { loadChatScenario } from "./chat-state/store";
import { loadPreExchangeScenario } from "./chat-state/snapshots";
import { previewChatAffordances, previewChatPrompt } from "./chat-prompt-preview";
import { PHYSICAL_GUIDANCE_BLOCK_HEADING } from "./chat-physical-guidance-render";
import {
  chatArchivist,
  dropChatFixture,
  emptyChatFixture,
  GARMENT_SEEDS,
  itemId,
  newChat,
  probeIntegrationDb,
  seedChatFixture,
  settleChatExchange,
  type ChatFixture,
  type ChatSeat,
} from "@/server/test-support";

const CUE_HEADING = "Physical detail worth noticing this turn";

/** Dense, thick, shoulder-length, loose — hair with something to say once it is wet. */
const HAIR_ATTRIBUTES = hairAttributeFixture({
  length: "shoulder_length",
  density: "dense",
  strandThickness: "thick",
  texture: "wavy",
  condition: "healthy",
  arrangement: "loose",
  // Projection-only: it must reach the cue line and never a band.
  color: "auburn",
});

const ready = await probeIntegrationDb("chat-affordance-cues.int.test", "character_chats");

let fixture: ChatFixture = emptyChatFixture();

const shirtId = () => itemId(fixture, "cottonShirt");

beforeAll(async () => {
  if (!ready) return;
  const seeded = await seedChatFixture({
    slug: "chat-affordance-cues-int",
    userName: "Affordance Cues Int",
    garments: [GARMENT_SEEDS.cottonShirt],
  });
  // The character needs authored hair for the domain to compile a profile at all.
  // `previewChatPrompt` takes the profile from its caller, so overriding it here is
  // the same profile every seam in this file sees.
  fixture = {
    ...seeded,
    profile: characterProfileSchema.parse({ ...seeded.profile, attributes: HAIR_ATTRIBUTES }),
  };
});

afterEach(() => vi.unstubAllEnvs());

afterAll(async () => {
  await dropChatFixture(fixture);
});

/** The continuity leg's output, parsed exactly as production parses it. */
function continuity(raw: unknown): ChatArchivist {
  return chatArchivist(chatContinuitySchema.parse(raw));
}

/** "What reaches the narrator right now", as the dev inspector renders it. */
async function narratorPrompt(chat: ChatSeat): Promise<string> {
  const preview = await previewChatPrompt({
    chatId: chat.chatId,
    memoryGroupId: chat.memoryGroupId,
    character: { id: fixture.characterId, name: fixture.characterName, profile: fixture.profile },
  });
  return `${preview.prefix}\n${preview.tail}`;
}

/**
 * A dressed conversation that has just come in out of the rain: the shirt makes
 * the wardrobe READABLE (unknown coverage fails closed and would silence
 * everything), the weather and the soaking are typed committed state.
 */
async function rainedOnChat(worn: readonly string[] = [shirtId()]): Promise<ChatSeat> {
  const chat = await newChat(fixture);
  mock.archivist = {
    value: continuity({
      environment: { precipitation: "rain", indoors: false },
      surfaceWetness: [{ location: "hair", direction: "increase", degree: 3, cause: "rain" }],
    }),
    degraded: false,
  };
  await settleChatExchange(fixture, { chat, wornItemIds: worn });
  return chat;
}

describe.runIf(ready)("retired affordance cues are Inspector-only", () => {
  it("ignores the obsolete switch in a live turn and leaves historical repeat state untouched", async () => {
    const chat = await rainedOnChat();
    const scenario = await loadChatScenario(chat.chatId);
    if (!scenario) throw new Error("scenario missing");
    const remembered: AffordanceCueState = {
      bands: { "historical:unused": "strong" },
      cues: ["historical:unused"],
      changedAt: { "historical:unused": 3 },
    };
    await db().update(characterChats).set({
      affordanceCues: remembered,
      preExchangeScenario: { ...scenario, affordanceCues: remembered },
    }).where(eq(characterChats.id, chat.chatId));
    expect((await loadPreExchangeScenario(chat.chatId))?.affordanceCues).toEqual(remembered);

    vi.stubEnv("CHAT_AFFORDANCE_CUES", "on");
    vi.stubEnv("CHAT_PHYSICAL_CONSTRAINTS", "on");
    vi.stubEnv("CHAT_RECOGNITION_CUES", "off");
    const character = { id: fixture.characterId, name: fixture.characterName, profile: fixture.profile };
    const preview = await previewChatAffordances({ chatId: chat.chatId, character });
    expect(preview.cues.some(({ line }) => /has separated into \w+, clinging strands/u.test(line))).toBe(true);
    expect(await narratorPrompt(chat)).not.toContain(CUE_HEADING);

    mock.archivist = { value: continuity({}), degraded: false };
    captured.system = "";
    const turn = await submitChatMessage({
      chatId: chat.chatId,
      memoryGroupId: chat.memoryGroupId,
      character,
      kind: "send",
      content: "Your loose hair is streaming freely behind you.",
      sink: new DiagnosticCollector(),
    });
    if (!turn.ok) throw new Error(`exchange rejected: ${turn.code}`);
    for await (const chunk of turn.stream) void chunk;
    expect(captured.system).toContain(PHYSICAL_GUIDANCE_BLOCK_HEADING);
    expect(captured.system).not.toContain(CUE_HEADING);

    const [row] = await db().select({
      cues: characterChats.affordanceCues,
      anchor: characterChats.preExchangeScenario,
    }).from(characterChats).where(eq(characterChats.id, chat.chatId));
    expect(row?.cues).toEqual(remembered);
    expect(row?.anchor).toHaveProperty("environment");
    expect(row?.anchor).not.toHaveProperty("affordanceCues");
  });

  it("can read malformed historical memory without repairing or rewriting it", async () => {
    const chat = await rainedOnChat();
    await db().execute(
      sql`update ${characterChats} set affordance_cues = '"already mentioned"'::jsonb where id = ${chat.chatId}`,
    );

    const sink = new DiagnosticCollector();
    const corrupt = await loadChatScenario(chat.chatId, sink);
    expect(corrupt?.affordanceCues).toEqual(emptyAffordanceCueState());
    expect(sink.items.find((d) => d.code === "parse.boundary_failed")?.path).toBe("character_chats.affordance_cues");
    mock.archivist = { value: continuity({}), degraded: false };
    await settleChatExchange(fixture, { chat });
    const [row] = await db().select({ cues: characterChats.affordanceCues })
      .from(characterChats).where(eq(characterChats.id, chat.chatId));
    expect(row?.cues).toBe("already mentioned");
  });
});
