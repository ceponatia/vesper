import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { PlaytestRun } from "@/contracts/turns/chat-playtest";
import { characterChats, characters, chatParticipants, db } from "@/server/db";
import {
  apiRequest, bindAuthUser, drainStream, endTestPool, expectApiError, expectJson,
  probeIntegrationDb, purgeOwnerRows, routeCtx, seedTestUser, withAuthUser,
} from "@/server/test-support";
import { POST as createOrdinaryChat } from "../../../chats/route";
import { POST as sendChat } from "../../../chats/[chatId]/route";
import { GET as runGet, POST as choose } from "./[chatId]/route";
import { GET as list, POST as start } from "./route";

const authState = vi.hoisted(() => ({ user: { id: "", email: "", name: "Playtest owner", role: "admin" as const } }));
const script = vi.hoisted(() => ({ prose: "", fail: false, prompts: [] as string[] }));
vi.mock("@/server/auth", async () => (await import("@/server/test-support")).routeAuthModule(authState));
vi.mock("../../../../../server/engine/character-chat", async (importOriginal) => {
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
const entryPath = "/api/admin/self/playtests";
const playtestPath = (chatId: string) => `${entryPath}/${chatId}`;
let otherOwnerId = "";

beforeAll(async () => {
  if (!ready) return;
  bindAuthUser(authState, await seedTestUser("playtest-owner", { role: "admin" }));
  otherOwnerId = (await seedTestUser("playtest-other", { role: "admin" })).id;
});
afterAll(async () => {
  if (!ready) return;
  await purgeOwnerRows([authState.user.id, otherOwnerId]);
  await endTestPool();
});

async function startFixture(): Promise<PlaytestRun> {
  const response = await list(apiRequest(entryPath), routeCtx());
  const { fixtures } = await expectJson<{ fixtures: Array<{ id: string }> }>(response, 200);
  const fixture = fixtures[0];
  if (!fixture) throw new Error("Smoke fixture missing");
  return expectJson<PlaytestRun>(await start(apiRequest(entryPath, { body: { fixtureId: fixture.id } }), routeCtx()), 201);
}

function readRun(chatId: string) {
  return runGet(apiRequest(playtestPath(chatId)), routeCtx({ chatId }));
}

function act(chatId: string, actionId: string) {
  return choose(apiRequest(playtestPath(chatId), { body: { actionId } }), routeCtx({ chatId }));
}

describe.runIf(ready)("Character Chat playtests with real authz and persistence", () => {
  it("keeps fixtures and normal chats separate, locks out other admins and non-admins, and commits one choice", async () => {
    const [ordinary] = await db().insert(characters)
      .values({ ownerId: authState.user.id, name: "Ordinary chat control" }).returning({ id: characters.id });
    if (!ordinary) throw new Error("Ordinary character missing");
    const { id: ordinaryChatId } = await expectJson<{ id: string }>(await createOrdinaryChat(
      apiRequest("/api/chats", { body: { characterIds: [ordinary.id], memory: "fresh" } }), routeCtx(),
    ), 201);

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
    expect(replaySeats[0]?.cast).not.toBe(seats[0]?.cast);

    const [chosen, alternate] = first.actions;
    if (!chosen || !alternate) throw new Error("Two choices required");
    await withAuthUser(authState, { id: otherOwnerId }, async () => {
      await expectApiError(await readRun(first.chatId), 404, "not_found");
      await expectApiError(await act(first.chatId, chosen.id), 404, "not_found");
    });
    await withAuthUser(authState, { role: "user" }, async () => {
      await expectApiError(await list(apiRequest(entryPath), routeCtx()), 404, "not_found");
      await expectApiError(await start(apiRequest(entryPath, { body: { fixtureId: first.fixture.id } }), routeCtx()), 404, "not_found");
      await expectApiError(await readRun(first.chatId), 404, "not_found");
      await expectApiError(await act(first.chatId, chosen.id), 404, "not_found");
    });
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
    script.prose = "Iris insists that no letter was posted and both letters are still in her hands.";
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
