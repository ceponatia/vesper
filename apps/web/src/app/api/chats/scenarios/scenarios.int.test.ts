import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { emptyCharacterProfile } from "@/contracts";
import { degradedChatArchivist } from "@/contracts/turns/chat-archivist";
import { ROOMMATE_SHOOT_ID, type RoommateShootEvent } from "@/contracts/turns/roommate-shoot";
import { newId } from "@/lib/ids";
import { characterChatMessages, characterChats, characters, chatPlaytestRuns, db } from "@/server/db";
import { loadChatScenario, loadChatState, readEngineComparisonStatus } from "@/server/engine";
import {
  apiRequest, bindAuthUser, drainStream, endTestPool, expectApiError, expectJson,
  probeIntegrationDb, purgeOwnerRows, routeCtx, seedTestUser, withAuthUser,
} from "@/server/test-support";
import { POST as createChat } from "../route";
import { GET as transcript, POST as sendChat } from "../[chatId]/route";
import { GET as exportChat } from "../[chatId]/export/route";
import { GET as scenarioGet } from "../[chatId]/scenario/route";
import { POST as addParticipant } from "../[chatId]/participants/route";
import { GET as list } from "./route";

const authState = vi.hoisted(() => ({ user: { id: "", email: "", name: "Playtest owner", role: "user" as const } }));
const script = vi.hoisted(() => ({
  prose: "",
  events: [] as RoommateShootEvent[],
  offeredContexts: [] as Array<string | undefined>,
  prompts: [] as string[],
  histories: [] as Array<Array<{ role: string; content: string }>>,
  fail: false,
  degrade: false,
}));
vi.mock("@/server/auth", async () => (await import("@/server/test-support")).routeAuthModule(authState));
vi.mock("@/server/engine/character-chat", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/server/engine/character-chat")>();
  return {
    ...actual,
    streamCharacterChat: (input: Parameters<typeof actual.streamCharacterChat>[0]) => {
      script.histories.push(input.history);
      script.prompts.push(input.system + "\n" + input.history.map((m) => m.content).join("\n"));
      return (async function* () {
        if (script.fail) throw new Error("scripted narration unavailable");
        yield script.prose;
      })();
    },
  };
});
vi.mock("@/server/engine/chat-memory", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/server/engine/chat-memory")>();
  return {
    ...actual,
    runChatExtraction: async (input: Parameters<typeof actual.runChatExtraction>[0]) => {
      script.offeredContexts.push(input.roommateShootContext);
      return {
        value: script.degrade ? null : { ...degradedChatArchivist(), roommateShootEvents: script.events },
        degraded: script.degrade,
        legs: { memory: script.degrade, continuity: script.degrade, character: script.degrade },
      };
    },
  };
});

const ready = await probeIntegrationDb("roommate-scenarios.int.test", "chat_playtest_runs");
const entryPath = "/api/chats/scenarios";
const retiredFixture = "letters-at-the-door-v1";
let otherOwnerId = "";
let firstCharacterId = "";
let secondCharacterId = "";
let minorId = "";
let unknownAgeId = "";
let foreignCharacterId = "";

beforeAll(async () => {
  if (!ready) return;
  bindAuthUser(authState, await seedTestUser("playtest-owner", { role: "user" }));
  otherOwnerId = (await seedTestUser("playtest-other", { role: "user" })).id;
  const makeCharacter = async (name: string, age: string, ownerId = authState.user.id) => {
    const profile = emptyCharacterProfile();
    const [row] = await db().insert(characters).values({
      ownerId,
      name,
      profile: { ...profile, age, playerRelationship: { ...profile.playerRelationship, kind: "estranged colleague" } },
    }).returning({ id: characters.id });
    if (!row) throw new Error("Could not seed character");
    return row.id;
  };
  firstCharacterId = await makeCharacter("Sable", "27");
  secondCharacterId = await makeCharacter("Nora", "29");
  minorId = await makeCharacter("Young character", "16");
  unknownAgeId = await makeCharacter("Unset age", "");
  foreignCharacterId = await makeCharacter("Foreign character", "30", otherOwnerId);
});

afterAll(async () => {
  if (!ready) return;
  await purgeOwnerRows([authState.user.id, otherOwnerId]);
  await endTestPool();
});

function create(body: { characterIds: string[]; memory: string; scenarioId?: string; presetId?: string }) {
  return createChat(apiRequest("/api/chats", { body }), routeCtx());
}

type Created = { id: string; memoryGroupId: string };

async function start(characterId = firstCharacterId) {
  return expectJson<Created>(await create({ characterIds: [characterId], memory: "fresh", scenarioId: ROOMMATE_SHOOT_ID }), 201);
}

function getMessagePage(chatId: string) {
  return transcript(apiRequest(`/api/chats/${chatId}`), routeCtx({ chatId }));
}

async function turn(chatId: string, content: string, prose: string, events: RoommateShootEvent[], kind = "send") {
  script.prose = prose;
  script.events = events;
  const response = await sendChat(apiRequest(`/api/chats/${chatId}`, { body: { content, kind } }), routeCtx({ chatId }));
  expect(response.status).toBe(200);
  return drainStream(response);
}

function event(kind: RoommateShootEvent["kind"], player = "", roommate = "", detail?: string): RoommateShootEvent {
  return { kind, player, roommate, detail };
}

async function read(chatId: string) {
  const state = (await loadChatScenario(chatId))?.roommateShoot;
  if (!state) throw new Error("No saved roommate progress");
  return state;
}

describe.runIf(ready)("Authored scenario starts and normal Character Chat settlement", () => {
  it("starts the roommate role locally for owned adults and preserves None, identity and privacy", async () => {
    const callCount = script.histories.length;
    const ordinary = await expectJson<Created>(await create({ characterIds: [firstCharacterId], memory: "fresh" }), 201);
    const first = await start();
    const replay = await start();
    const second = await start(secondCharacterId);
    expect(new Set([ordinary.memoryGroupId, first.memoryGroupId, replay.memoryGroupId, second.memoryGroupId]).size).toBe(4);
    expect(script.histories).toHaveLength(callCount);
    expect(await expectJson<{ messages: unknown[] }>(await getMessagePage(ordinary.id), 200)).toMatchObject({ messages: [] });
    expect(await read(replay.id)).toMatchObject({ status: "invited" });
    expect(await read(first.id)).toMatchObject({ status: "invited" });
    expect(await loadChatScenario(first.id)).toMatchObject({
      sceneMemory: { current: "the living room" },
      calendarStart: { hour: 16 },
    });
    expect(await loadChatState(first.id, firstCharacterId)).toMatchObject({ relationship: { kind: "roommate" } });
    expect(await loadChatState(second.id, secondCharacterId)).toMatchObject({ relationship: { kind: "roommate" } });
    await turn(ordinary.id, "Hello.", "Hello again.", []);
    expect(script.offeredContexts.at(-1)).toBeUndefined();
    expect(await loadChatState(ordinary.id, firstCharacterId)).toMatchObject({ relationship: { kind: "estranged colleague" } });
    const continued = await expectJson<Created>(await create({ characterIds: [firstCharacterId], memory: "shared" }), 201);
    expect(continued.memoryGroupId).toBe(ordinary.memoryGroupId);
    expect(await readEngineComparisonStatus(first.id)).toMatchObject({ active: false, canStart: false });
    await expectApiError(await addParticipant(
      apiRequest(`/api/chats/${first.id}/participants`, { body: { characterId: secondCharacterId } }), routeCtx({ chatId: first.id }),
    ), 409, "fixed_roster");
    await withAuthUser(authState, { id: otherOwnerId }, async () => {
      await expectApiError(await getMessagePage(first.id), 404, "not_found");
    });

    const base = { characterIds: [firstCharacterId], memory: "fresh", scenarioId: ROOMMATE_SHOOT_ID };
    await expectApiError(await create({ ...base, characterIds: [foreignCharacterId] }), 404, "not_found");
    await expectApiError(await create({ ...base, characterIds: [minorId] }), 400, "adult_character_required");
    await expectApiError(await create({ ...base, characterIds: [unknownAgeId] }), 400, "adult_character_required");
    await expectApiError(await create({ ...base, characterIds: [firstCharacterId, secondCharacterId] }), 400, "invalid_scenario");
    await expectApiError(await create({ ...base, memory: "shared" }), 400, "invalid_scenario");
    await expectApiError(await create({ ...base, presetId: "saved-preset" }), 400, "invalid_scenario");

    const surfaces = [
      await getMessagePage(first.id),
      await scenarioGet(apiRequest(`/api/chats/${first.id}/scenario`), routeCtx({ chatId: first.id })),
      await exportChat(apiRequest(`/api/chats/${first.id}/export?format=json`), routeCtx({ chatId: first.id })),
    ];
    for (const response of surfaces) {
      expect(response.status).toBe(200);
      const body = await response.text();
      expect(body).not.toMatch(/roommateShoot|privately like the player|exchangedFlirt/);
    }
  });

  it("saves ordinary turns, preserves a boundary after a tangent, retakes safely, and leaves without finishing", async () => {
    const { id } = await start();
    type Transcript = { messages: Array<{ id: string; role: string; content: string; meta: unknown }> };
    const firstPage = await expectJson<Transcript>(await getMessagePage(id), 200);
    expect(firstPage.messages).toHaveLength(1);
    const [opening] = firstPage.messages;
    if (!opening) throw new Error("No saved opening message");
    expect(opening).toMatchObject({ role: "assistant", meta: { scenarioOpening: true } });
    expect(opening.content).toContain("living room");
    expect(opening.content).toContain("sofa");
    expect(opening.content).toContain("think you could help me?");
    expect(await read(id)).toMatchObject({ status: "invited", lastReplyId: opening.id });
    const modelCalls = script.histories.length;
    await expectApiError(await sendChat(apiRequest(`/api/chats/${id}`, { body: { kind: "regenerate", content: "" } }), routeCtx({ chatId: id })), 400, "nothing_to_regenerate");
    expect(script.histories).toHaveLength(modelCalls);
    expect(await expectJson<Transcript>(await getMessagePage(id), 200)).toMatchObject({ messages: [opening] });
    const yes = "I can help take the portraits.";
    const ack = "Great, let's do portraits.";
    await turn(id, yes, ack, [event("agree_shoot", yes, ack)]);
    const history = script.histories.at(-1);
    expect(history).toHaveLength(2);
    expect(history?.[0]).toEqual({ role: "assistant", content: opening.content });
    expect(history?.[1]).toMatchObject({ role: "user", content: expect.stringContaining(yes) });
    expect(await read(id)).toMatchObject({ status: "shooting" });
    const advice = "Let's put the lamp behind the chair.";
    const moved = "She puts the lamp behind the chair.";
    await turn(id, advice, moved, [event("set_up", advice, moved, "Lamp behind the chair")]);
    expect(await read(id)).toMatchObject({ setup: "Lamp behind the chair", keeper: "" });
    // A replacement take with no usable evidence restores the last accepted
    // anchor, rather than keeping a setup only the discarded reply established.
    script.degrade = true;
    try {
      await turn(id, "", "She pauses, studying the angle.", [], "regenerate");
    } finally {
      script.degrade = false;
    }
    expect(await read(id)).toMatchObject({ status: "shooting", setup: "", keeper: "" });
    const boundary = "No, I'd rather stick to portraits.";
    await turn(id, boundary, "She nods and keeps it professional.", [event("portrait_boundary", boundary)]);
    const before = await read(id);
    const tangent = "Did the landlord fix the kitchen sink?";
    expect(await turn(id, tangent, "She says it was repaired yesterday.", [])).toContain("repaired");
    expect(await read(id)).toEqual(before);
    expect(script.prompts.at(-1)).toContain("portraits-only boundary");
    expect((await getMessagePage(id)).status).toBe(200);
    const departure = "I get up and leave; I'm late for work.";
    expect(await turn(id, departure, "She steps aside to let him go.", [event("pause", departure)])).toContain("let him go");
    expect(await read(id)).toMatchObject({ status: "paused", portraitsOnly: true, keeper: "", privateTime: false });
  });

  it("locks the next set until the specific pending offer is accepted and leaves earlier work intact on a no", async () => {
    const { id } = await start();
    const yes = "I've got a little time. Let's take your portraits.";
    const conf = "Thanks. Let's go by the window.";
    await turn(id, yes, conf, [event("agree_shoot", yes, conf)]);
    const joke = "Is there a side that isn't trouble?";
    const tease = "Wouldn't you like to know?";
    await turn(id, joke, tease, [event("mutual_flirt", joke, tease)]);
    const request = "Could you take some barefoot detail shots?";
    await turn(id, "I check the exposure.", request, [event("offer_detail", "", request)]);
    await turn(id, "Maybe. What's the framing?", "We can decide later.", []);
    expect(await read(id)).toMatchObject({ detailShots: "offered", nextSet: "not_offered", privateTime: false });
    expect(script.prompts.at(-1)).not.toContain("Are you okay if I take my top off");
    const detailYes = "Yes, we can do the close-ups you asked about.";
    await turn(id, detailYes, "She adjusts the lighting for the detail setup.", [event("agree_detail", detailYes)]);
    const next = "Would you be comfortable with a different set where I take my top off?";
    await turn(id, "I set the camera down beside me.", next, [event("offer_next_set", "", next)]);
    expect(script.prompts.at(-1)).toContain("Are you okay if I take my top off");
    const no = "Not for this set, thanks. The close-ups are fine.";
    await turn(id, no, "Of course. Let's stick to the close-ups.", [event("decline_next_set", no)]);
    expect(await read(id)).toMatchObject({ detailShots: "agreed", nextSet: "declined", portraitsOnly: false, privateTime: false });
    const keeper = "Let's keep the second close-up.";
    const agreed = "Agreed, the second one.";
    await turn(id, keeper, agreed, [event("finish", keeper, agreed, "Second close-up")]);
    expect(script.prompts.at(-1)).not.toContain("Are you okay if I take my top off");
    expect(await read(id)).toMatchObject({ status: "finished", keeper: "Second close-up", privateTime: false });
  });

  it("does not turn a failed narrator response into shoot progress", async () => {
    const { id } = await start();
    const before = await read(id);
    script.fail = true;
    try {
      await turn(id, "Can I help you with anything?", "Unreachable", [event("invite", "", "Unreachable")]);
    } finally {
      script.fail = false;
    }
    expect(await read(id)).toEqual(before);
  });

  it("retires the letter launch but retains historic transcript and receipt", async () => {
    const { fixtures } = await expectJson<{ fixtures: Array<{ id: string }> }>(await list(apiRequest(entryPath), routeCtx()), 200);
    expect(fixtures.map((f) => f.id)).toEqual([ROOMMATE_SHOOT_ID]);
    await expectApiError(await create({
      characterIds: [firstCharacterId], memory: "fresh", scenarioId: retiredFixture,
    }), 404, "not_found");
    const old = await expectJson<Created>(await create({ characterIds: [firstCharacterId], memory: "fresh" }), 201);
    const saved = { actionId: "post-envelope", summary: "The envelope is in the letterbox.", clockMinutes: 25 };
    await db().insert(chatPlaytestRuns).values({ chatId: old.id, fixtureId: retiredFixture, outcome: saved });
    await db().insert(characterChatMessages).values({ id: newId(), chatId: old.id, role: "assistant", content: "The letter is ready." });
    expect(await (await getMessagePage(old.id)).text()).toContain("The letter is ready.");
    expect((await loadChatScenario(old.id))?.roommateShoot).toBeUndefined();
    const [row] = await db().select({ outcome: chatPlaytestRuns.outcome }).from(chatPlaytestRuns).where(eq(chatPlaytestRuns.chatId, old.id));
    expect(row?.outcome).toEqual(saved);
    const [chat] = await db().select({ id: characterChats.id }).from(characterChats).where(eq(characterChats.id, old.id));
    expect(chat?.id).toBe(old.id);
  });
});
