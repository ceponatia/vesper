import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { PlaytestRun } from "@/contracts/turns/chat-playtest";
import { characterChats, characters, chatParticipants, db } from "@/server/db";
import { readEngineComparisonStatus } from "@/server/engine";
import {
  apiRequest, bindAuthUser, drainStream, endTestPool, expectApiError, expectJson,
  probeIntegrationDb, purgeOwnerRows, routeCtx, seedTestUser, withAuthUser,
} from "@/server/test-support";
import { POST as createChat } from "../route";
import { GET as transcript, PATCH as updateChat, POST as sendChat } from "../[chatId]/route";
import { GET as runGet, POST as choose } from "../[chatId]/authored-scenario/route";
import { GET as list } from "./route";
import { POST as addParticipant } from "../[chatId]/participants/route";

const authState = vi.hoisted(() => ({ user: { id: "", email: "", name: "Playtest owner", role: "user" as const } }));
const script = vi.hoisted(() => ({ prose: "", fail: false, prompts: [] as string[] }));
vi.mock("@/server/auth", async () => (await import("@/server/test-support")).routeAuthModule(authState));
vi.mock("../../../../server/engine/character-chat", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../../../../server/engine/character-chat")>();
  return {
    ...actual,
    streamCharacterChat: (input: Parameters<typeof actual.streamCharacterChat>[0]) => {
      script.prompts.push(input.system);
      return (async function* () {
        if (script.fail) throw new Error("scripted narration unavailable");
        yield script.prose;
      })();
    },
  };
});

const ready = await probeIntegrationDb("playtests.int.test", "chat_playtest_runs");
const entryPath = "/api/chats/scenarios";
const playtestPath = (chatId: string) => `/api/chats/${chatId}/authored-scenario`;
let otherOwnerId = "";
let firstCharacterId = "";
let secondCharacterId = "";
let foreignCharacterId = "";

beforeAll(async () => {
  if (!ready) return;
  bindAuthUser(authState, await seedTestUser("playtest-owner", { role: "user" }));
  otherOwnerId = (await seedTestUser("playtest-other", { role: "user" })).id;
  const makeCharacter = async (name: string, ownerId = authState.user.id) => {
    const [row] = await db().insert(characters).values({ ownerId, name }).returning({ id: characters.id });
    if (!row) throw new Error("Could not seed character");
    return row.id;
  };
  firstCharacterId = await makeCharacter("Sable");
  secondCharacterId = await makeCharacter("Nora");
  foreignCharacterId = await makeCharacter("Foreign character", otherOwnerId);
});
afterAll(async () => {
  if (!ready) return;
  await purgeOwnerRows([authState.user.id, otherOwnerId]);
  await endTestPool();
});

function create(body: { characterIds: string[]; memory: string; scenarioId?: string; presetId?: string }) {
  return createChat(apiRequest("/api/chats", { body }), routeCtx());
}

async function startFixture(characterId = firstCharacterId): Promise<PlaytestRun> {
  const response = await list(apiRequest(entryPath), routeCtx());
  const { fixtures } = await expectJson<{ fixtures: Array<{ id: string }> }>(response, 200);
  const fixture = fixtures[0];
  if (!fixture) throw new Error("Smoke fixture missing");
  const { id } = await expectJson<{ id: string }>(await create({
    characterIds: [characterId], memory: "fresh", scenarioId: fixture.id,
  }), 201);
  return expectJson<PlaytestRun>(await readRun(id), 200);
}

function readRun(chatId: string) {
  return runGet(apiRequest(playtestPath(chatId)), routeCtx({ chatId }));
}

function act(chatId: string, actionId: string) {
  return choose(apiRequest(playtestPath(chatId), { body: { actionId } }), routeCtx({ chatId }));
}

describe.runIf(ready)("Character Chat playtests with real authz and persistence", () => {
  it("uses existing characters, isolates memory, enforces ownership, and commits only one choice", async () => {
    const { id: ordinaryChatId, memoryGroupId: ordinaryGroup } = await expectJson<{ id: string; memoryGroupId: string }>(
      await create({ characterIds: [firstCharacterId], memory: "fresh" }), 201,
    );

    const first = await startFixture();
    const replay = await startFixture();
    expect(first.chatId).not.toBe(replay.chatId);
    expect(replay).toEqual({ ...first, chatId: replay.chatId });
    const seats = await db().select({ memory: chatParticipants.memoryGroupId, cast: chatParticipants.characterId })
      .from(chatParticipants).where(eq(chatParticipants.chatId, first.chatId));
    const replaySeats = await db().select({ memory: chatParticipants.memoryGroupId, cast: chatParticipants.characterId })
      .from(chatParticipants).where(eq(chatParticipants.chatId, replay.chatId));
    expect(seats).toHaveLength(1);
    expect(replaySeats).toHaveLength(1);
    expect(replaySeats[0]?.memory).not.toBe(seats[0]?.memory);
    expect(seats[0]?.cast).toBe(firstCharacterId);
    expect(replaySeats[0]?.cast).toBe(firstCharacterId);
    expect(seats[0]?.memory).not.toBe(ordinaryGroup);
    expect(first.characterName).toBe("Sable");
    const secondCast = await startFixture(secondCharacterId);
    expect(secondCast.characterName).toBe("Nora");
    expect(secondCast.situation).toBe(first.situation);
    expect(await db().select({ id: characters.id }).from(characters).where(eq(characters.ownerId, authState.user.id)))
      .toHaveLength(2);
    const envelope = await expectJson<{ chat: { hasAuthoredScenario: boolean } }>(
      await transcript(apiRequest(`/api/chats/${first.chatId}`), routeCtx({ chatId: first.chatId })), 200,
    );
    expect(envelope.chat.hasAuthoredScenario).toBe(true);
    expect(await readEngineComparisonStatus(first.chatId)).toMatchObject({ active: false, canStart: false });
    await expectApiError(await addParticipant(
      apiRequest(`/api/chats/${first.chatId}/participants`, { body: { characterId: secondCharacterId } }),
      routeCtx({ chatId: first.chatId }),
    ), 409, "fixed_roster");
    const { memoryGroupId: continuedGroup } = await expectJson<{ memoryGroupId: string }>(
      await create({ characterIds: [firstCharacterId], memory: "shared" }), 201,
    );
    expect(continuedGroup).toBe(ordinaryGroup);

    const [chosen, alternate] = first.actions;
    if (!chosen || !alternate) throw new Error("Two choices required");
    await withAuthUser(authState, { id: otherOwnerId }, async () => {
      await expectApiError(await readRun(first.chatId), 404, "not_found");
      await expectApiError(await act(first.chatId, chosen.id), 404, "not_found");
    });
    const countChats = async () => (await db().select({ id: characterChats.id }).from(characterChats)
      .where(eq(characterChats.ownerId, authState.user.id))).length;
    const count = await countChats();
    const config = { characterIds: [firstCharacterId], memory: "fresh", scenarioId: first.fixture.id };
    await expectApiError(await create({ ...config, characterIds: [foreignCharacterId] }), 404, "not_found");
    await expectApiError(await create({ ...config, characterIds: [firstCharacterId, secondCharacterId] }), 400, "invalid_scenario");
    await expectApiError(await create({ ...config, memory: "shared" }), 400, "invalid_scenario");
    await expectApiError(await create({ ...config, presetId: "saved-preset" }), 400, "invalid_scenario");
    await expectApiError(await create({ ...config, scenarioId: "unknown-scenario" }), 404, "not_found");
    expect(await countChats()).toBe(count);
    await expectApiError(await act(ordinaryChatId, chosen.id), 404, "not_found");
    await expectApiError(await act(first.chatId, "invented-choice"), 409, "unavailable_action");
    expect(await expectJson(await readRun(first.chatId), 200)).toEqual(first);

    const settled = await expectJson<PlaytestRun>(await act(first.chatId, chosen.id), 200);
    expect(settled.clockMinutes).toBe(first.clockMinutes + chosen.minutes);
    expect(settled.outcome).toMatchObject({ actionId: chosen.id, clockMinutes: settled.clockMinutes });
    expect(settled.actions).toEqual([]);
    expect(await expectJson(await readRun(first.chatId), 200)).toEqual(settled);
    expect(await expectJson(await act(first.chatId, chosen.id), 200)).toEqual(settled);
    await expectApiError(await act(first.chatId, alternate.id), 409, "unavailable_action");
    expect(await expectJson(await readRun(replay.chatId), 200)).toEqual(replay);
    const [settledChat] = await db().select({ clock: characterChats.clockMinutes }).from(characterChats)
      .where(eq(characterChats.id, first.chatId));
    expect(settledChat?.clock).toBe(settled.clockMinutes);
    const [untouched] = await db().select({ clock: characterChats.clockMinutes }).from(characterChats)
      .where(eq(characterChats.id, ordinaryChatId));
    expect(untouched?.clock).toBe(0);
    await expectJson(await updateChat(
      apiRequest(`/api/chats/${first.chatId}`, { method: "PATCH", body: { archived: true } }),
      routeCtx({ chatId: first.chatId }),
    ), 200);
    expect(await expectJson(await readRun(first.chatId), 200)).toEqual(settled);
    await expectApiError(await act(first.chatId, chosen.id), 404, "not_found");
  });

  it("shows the committed outcome even when ordinary narration contradicts it or fails", async () => {
    const first = await startFixture();
    const [chosen] = first.actions;
    if (!chosen) throw new Error("Smoke choice missing");
    const settled = await expectJson<PlaytestRun>(await act(first.chatId, chosen.id), 200);
    const outcome = settled.outcome;
    if (!outcome) throw new Error("Choice did not settle");
    const reply = (content: string) => sendChat(
      apiRequest(`/api/chats/${first.chatId}`, { body: { content } }), routeCtx({ chatId: first.chatId }),
    );
    script.prose = "Sable insists that no letter was posted and both letters are still in her hands.";
    const response = await reply('"What happened to the letters?"');
    expect(response.status).toBe(200);
    expect(await drainStream(response)).toContain("no letter was posted");
    expect(script.prompts.some((prompt) => prompt.includes(outcome.summary))).toBe(true);
    expect(await expectJson(await readRun(first.chatId), 200)).toEqual(settled);
    const calls = script.prompts.length;
    script.fail = true;
    try {
      await drainStream(await reply('"Can you repeat that?"'));
    } finally {
      script.fail = false;
    }
    expect(script.prompts.length).toBeGreaterThan(calls);
    expect(await expectJson(await readRun(first.chatId), 200)).toEqual(settled);
  });
});
