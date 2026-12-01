import { and, desc, eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { characterChatMessages, characterChats, db } from "../db";
import { submitChatMessage } from "./chat-pipeline";
import { commitConversation, readConversationCut } from "./chat-conversation-store";
import { editChatState } from "./chat-state/edit";
import type { SubmitChatMessageInput } from "./chat-turn-types";
import { DiagnosticCollector } from "@/contracts";
import { loadChatExchangeTraces } from "../memory";
import {
  dropChatFixture,
  emptyChatFixture,
  newChat,
  probeIntegrationDb,
  seedChatFixture,
  type ChatFixture,
  type ChatSeat,
} from "@/server/test-support";

const replay = vi.hoisted(() => ({ prompts: [] as string[], reply: "", abort: false }));

// Replay fixture at the narrator boundary; the production coordinator, reply
// stream, guards and Postgres settlement run normally. Other AI legs use AI_FAKE.
vi.mock("./character-chat", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./character-chat")>();
  return {
    ...actual,
    streamCharacterChat: (input: Parameters<typeof actual.streamCharacterChat>[0]) => {
      replay.prompts.push(input.system + "\n" + input.history.map(({ content }) => content).join("\n"));
      const content = replay.reply;
      const abort = replay.abort;
      return (async function* () {
        if (content) yield content;
        if (abort) throw new Error("replayed provider interruption");
      })();
    },
  };
});

const ready = await probeIntegrationDb("chat-conversation.int.test", "character_chats");
let fixture: ChatFixture = emptyChatFixture();
beforeAll(async () => {
  if (ready) fixture = await seedChatFixture({ slug: "conversation-pilot", userName: "Conversation Pilot" });
});
afterAll(async () => { await dropChatFixture(fixture); });

function question() { return `${fixture.characterName} asks you, "Pasta or leftovers?"`; }
function quiet() { return `${fixture.characterName} goes back to chopping.`; }

async function drive(
  seat: ChatSeat,
  reply: string,
  options: Pick<SubmitChatMessageInput, "kind" | "content" | "targetMessageId">,
  abort = false,
) {
  replay.reply = reply;
  replay.abort = abort;
  const callCount = replay.prompts.length;
  const result = await submitChatMessage({
    chatId: seat.chatId,
    memoryGroupId: seat.memoryGroupId,
    character: { id: fixture.characterId, name: fixture.characterName, profile: fixture.profile },
    ...options,
  });
  if (!result.ok) throw new Error(`Exchange rejected: ${result.code}`);
  let streamed = "";
  for await (const chunk of result.stream) streamed += chunk;
  expect(replay.prompts).toHaveLength(callCount + 1);
  return { streamed, prompt: replay.prompts[callCount] ?? "" };
}

async function latestUserId(chatId: string): Promise<string> {
  const [row] = await db().select({ id: characterChatMessages.id }).from(characterChatMessages)
    .where(and(eq(characterChatMessages.chatId, chatId), eq(characterChatMessages.role, "user")))
    .orderBy(desc(characterChatMessages.createdAt), desc(characterChatMessages.id)).limit(1);
  if (!row) throw new Error("user turn missing");
  return row.id;
}
const cut = (seat: ChatSeat) => readConversationCut({ chatId: seat.chatId, npcId: fixture.characterId });
const setPresence = (seat: ChatSeat, presence: "present" | "away") => editChatState({
  chatId: seat.chatId, characterId: fixture.characterId, ownerId: fixture.userId,
  profile: fixture.profile, patch: { presence },
});

describe.runIf(ready)("the one-on-one conversation pilot through the real Character Chat coordinator", () => {
  it("replays quiet, addressed, warning, nonverbal and pending beats without requiring another narrator call", async () => {
    const seat = await newChat(fixture);
    const arrival = await drive(seat, quiet(), { kind: "send", content: "I walk into the kitchen." });
    expect(arrival.prompt).toContain("No conversation is established");
    expect(arrival.streamed).toBe(quiet());
    const direct = await drive(seat, `${fixture.characterName} says, "By the sink."`, {
      kind: "send", content: `I ask ${fixture.characterName}, "Where are the keys?"`,
    });
    expect(direct.prompt).toContain("Give a known answer to a clear question directly");
    expect(direct.streamed).toContain("By the sink.");
    const gesture = await drive(seat, `${fixture.characterName} points to the counter.`, {
      kind: "send", content: `I ask ${fixture.characterName}, "Can you point to the cups?"`,
    });
    expect(gesture.prompt).toContain("a gesture or deliberate silence");
    expect(gesture.streamed).not.toContain('"');
    const warning = await drive(seat, `${fixture.characterName} says, "Careful, the pan is hot!"`, {
      kind: "send", content: `I say to ${fixture.characterName}, "Let’s stop talking for now."`,
    });
    expect(warning.prompt).toContain("The player ended this conversation");
    const [stored] = await db().select({ lineage: characterChats.conversationState })
      .from(characterChats).where(eq(characterChats.id, seat.chatId));
    expect(stored?.lineage).toMatchObject({ current: { state: { mode: "none" } } });
    expect((await cut(seat))?.previous?.state.mode).toBe("none");

    await drive(seat, question(), { kind: "continue" });
    const before = await cut(seat);
    if (!before?.previous) throw new Error("expected one committed question");
    expect(before.previous.state.pending?.turnsLeft).toBe(3);
    const available = await drive(seat, quiet(), { kind: "send", content: "I put a spoon on the counter." });
    expect(available.prompt).toContain("One question is still unanswered");
    expect(available.streamed).not.toContain("Pasta");
    expect((await cut(seat))?.previous?.state.pending?.turnsLeft).toBe(2);
    const stale = await commitConversation({
      chatId: seat.chatId, npcId: fixture.characterId, replyId: before.previous.replyId, guardId: before.previous.guardId,
      traceId: before.previous.traceId, state: before.previous.state, cut: before, sink: new DiagnosticCollector(),
    });
    expect(stale).toBe(false);

    const traceId = (await cut(seat))?.previous?.traceId;
    if (!traceId) throw new Error("committed take has no trace");
    const coverage = await vi.waitFor(async () => {
      const [trace] = await loadChatExchangeTraces({ chatId: seat.chatId, traceId });
      const found = trace?.coverage.find((entry) => entry.family === "conversation");
      expect(found).toBeDefined();
      return found;
    });
    expect(coverage).toMatchObject({ reason: "active:ongoing_exchange:unknown", count: 3 });
    expect(JSON.stringify(coverage)).not.toContain("Pasta or leftovers");

    // The normal composer sends text as typed; quoted dialogue needs no speaker
    // tag when the only in-scene NPC just asked a question.
    const answered = await drive(seat, `${fixture.characterName} reaches for the pasta.`, {
      kind: "send", content: '"Pasta."',
    });
    expect(answered.prompt).toContain("The player answered the pending question");
    expect((await cut(seat))?.previous?.state).toEqual({ mode: "active", pending: null });
  });

  it("uses actual committed lineage across OOC, interrupted/failed replies, reruns and retakes", async () => {
    const seat = await newChat(fixture);
    await drive(seat, question(), { kind: "open" });
    await drive(seat, "((We can slow the pace.))", { kind: "send", content: "((Can we slow the pace?))" });
    expect((await cut(seat))?.previous?.state.pending?.turnsLeft).toBe(3);
    await drive(seat, "Nora pauses.", { kind: "send", content: "I wait." }, true);
    expect((await cut(seat))?.previous?.state.pending?.turnsLeft).toBe(3);
    const rerunInterrupted = await latestUserId(seat.chatId);
    await drive(seat, quiet(), { kind: "rerun", targetMessageId: rerunInterrupted });
    expect((await cut(seat))?.previous?.state.pending?.turnsLeft).toBe(2);

    // A failed replacement deletes the prior reply before attempting it.
    await drive(seat, "", { kind: "rerun", targetMessageId: rerunInterrupted });
    expect((await cut(seat))?.previous?.state.pending?.turnsLeft).toBe(3);
    await drive(seat, quiet(), { kind: "rerun", targetMessageId: rerunInterrupted });
    expect((await cut(seat))?.previous?.state.pending?.turnsLeft).toBe(2);
    await drive(seat, quiet(), { kind: "regenerate" });
    expect((await cut(seat))?.previous?.state.pending?.turnsLeft).toBe(2);

    await setPresence(seat, "away");
    await drive(seat, quiet(), { kind: "continue" });
    expect((await cut(seat))?.previous?.state).toMatchObject({ mode: "paused", pending: { turnsLeft: 1 } });
    await setPresence(seat, "present");
    const returned = await drive(seat, quiet(), { kind: "send", content: "I return without speaking." });
    expect(returned.prompt).toContain("Arrival, proximity, or silence does not restart it");
    expect((await cut(seat))?.previous?.state).toEqual({ mode: "paused", pending: null });
  });
});
