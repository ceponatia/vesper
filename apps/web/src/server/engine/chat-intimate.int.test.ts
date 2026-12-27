import { and, desc, eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { GET as getChat } from "@/app/api/chats/[chatId]/route";
import { DELETE as removeMessage, PATCH as editMessage } from "@/app/api/chats/[chatId]/messages/[messageId]/route";
import { activityLines } from "@/contracts/turns/chat-intimate";
import { parseChatMessageMeta } from "@/contracts/turns/chat-message-meta";
import { characterProfileSchema, type CharacterProfile } from "@/contracts/world/profile";
import { characterChatMessages, characterChats, characters, db, personas } from "@/server/db";
import {
  apiRequest,
  dropChatFixture,
  emptyChatFixture,
  expectJson,
  newChat,
  probeIntegrationDb,
  routeCtx,
  seedChatFixture,
  type ChatSeat,
} from "@/server/test-support";
import { submitChatMessage } from "./chat-pipeline";
import { editChatState } from "./chat-state/edit";
import type { SubmitChatMessageInput } from "./chat-turn-types";

const auth = vi.hoisted(() => ({ user: { id: "", email: "", name: "Activity Pilot", role: "admin" as const } }));
vi.mock("@/server/auth", async () => (await import("@/server/test-support")).routeAuthModule(auth));

const replay = vi.hoisted(() => ({ prompts: [] as string[], reply: "" }));

// Drive the production coordinator, stream and settlement against Postgres.
// Only the narrator output is replayed. The remaining AI legs use AI_FAKE.
vi.mock("./character-chat", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./character-chat")>();
  return {
    ...actual,
    streamCharacterChat: async function* (input: Parameters<typeof actual.streamCharacterChat>[0]) {
      replay.prompts.push([input.system, ...input.history.map(({ content }) => content)].join("\n"));
      if (replay.reply) yield replay.reply;
      if (replay.reply === "Interrupted response.") {
        input.onCompletion?.({
          provider: "featherless", modelId: "fixture", finishReason: "error", attempts: 1,
          rawTextLength: replay.reply.length, visibleTextLength: replay.reply.length, visibleTextChars: 20,
        });
      }
    },
  };
});

const ready = await probeIntegrationDb("chat-intimate.int.test", "character_chats");
let fixture = emptyChatFixture();
let personaId = "";

beforeAll(async () => {
  if (!ready) return;
  fixture = await seedChatFixture({ slug: "activity-pilot", userName: auth.user.name });
  auth.user.id = fixture.userId;
  fixture.profile = characterProfileSchema.parse({
    ...fixture.profile,
    age: "32",
    attributes: [{ id: "feet.smell", value: "musky", source: "manual" }],
    traits: [{ id: "temperament.confidence", value: 70, source: "manual" }],
    intimatePreference: {
      interest: "foot-fetish",
      acceptance: "accepting",
      overrides: [
        { action: "action.sniff_feet", role: "recipient", disposition: "enjoying", initiation: "volunteer" },
      ],
    },
  });
  await db().update(characters).set({ profile: fixture.profile }).where(eq(characters.id, fixture.characterId));
  const [persona] = await db().insert(personas).values({
    ownerId: fixture.userId,
    title: "Morgan",
    name: "Morgan",
    profile: { age: "30", speciesId: "human", intimatePreference: { interest: "foot-fetish" } },
  }).returning({ id: personas.id });
  if (!persona) throw new Error("Failed to create the activity pilot persona");
  personaId = persona.id;
});

afterAll(async () => { await dropChatFixture(fixture); });

async function activityChat(): Promise<ChatSeat> {
  const seat = await newChat(fixture);
  await db().update(characterChats).set({
    playerState: { personaId, wornItemIds: [], seeded: true, wardrobeKnown: true },
  }).where(eq(characterChats.id, seat.chatId));
  await editChatState({
    chatId: seat.chatId,
    characterId: fixture.characterId,
    ownerId: fixture.userId,
    profile: fixture.profile,
    patch: { wornItemIds: [], regard: 30, familiarity: 40 },
  });
  return seat;
}

async function drive(
  seat: ChatSeat,
  options: Pick<SubmitChatMessageInput, "kind" | "content" | "targetMessageId">,
  reply = `${fixture.characterName} settles back on the sofa.`,
  profile: CharacterProfile = fixture.profile,
) {
  replay.reply = reply;
  const call = replay.prompts.length;
  const result = await submitChatMessage({
    chatId: seat.chatId,
    memoryGroupId: seat.memoryGroupId,
    character: { id: fixture.characterId, name: fixture.characterName, profile },
    ...options,
  });
  if (!result.ok) throw new Error(`Exchange rejected: ${result.code}`);
  let streamed = "";
  for await (const chunk of result.stream) streamed += chunk;
  expect(replay.prompts).toHaveLength(call + 1);
  if (reply) expect(streamed).toContain(reply);
  return replay.prompts[call] ?? "";
}

const send = (seat: ChatSeat, line: keyof typeof activityLines, reply?: string) =>
  drive(seat, { kind: "send", content: activityLines[line] }, reply);

async function latestMessage(seat: ChatSeat, role: "user" | "assistant") {
  const [row] = await db().select({ id: characterChatMessages.id, meta: characterChatMessages.meta })
    .from(characterChatMessages)
    .where(and(eq(characterChatMessages.chatId, seat.chatId), eq(characterChatMessages.role, role)))
    .orderBy(desc(characterChatMessages.createdAt), desc(characterChatMessages.id)).limit(1);
  if (!row) throw new Error(`Expected a persisted ${role} message`);
  return row;
}

async function savedActivity(seat: ChatSeat) {
  const row = await latestMessage(seat, "assistant");
  const receipt = parseChatMessageMeta(row.meta).intimate;
  if (!receipt) throw new Error("Expected an activity receipt on the persisted assistant message");
  return { id: row.id, receipt };
}

describe.runIf(ready)("Character Chat activity decisions", () => {
  it("persists a proposal, authorization, onset and stop, then preserves or recalculates them according to the retake", async () => {
    const seat = await activityChat();
    const disclosurePrompt = await send(seat, "disclose");
    expect(disclosurePrompt).not.toContain("musky");
    const disclosed = await savedActivity(seat);
    expect(disclosed.receipt.sniff).toMatchObject({
      phase: "idle",
      actor: { knowsInterest: false },
      recipient: { knowsInterest: true },
    });

    const proposalPrompt = await send(seat, "pause", `${fixture.characterName} says, "You can come closer if you’d like."`);
    expect(proposalPrompt).toContain("Activity decision");
    expect(proposalPrompt).toContain("Phase: pending");
    expect(proposalPrompt).not.toContain("musky");
    const proposed = await savedActivity(seat);
    expect(proposed.receipt).toMatchObject({
      result: "offer",
      sniff: { phase: "pending", proposer: fixture.characterId, revision: disclosed.receipt.sniff.revision + 1 },
    });

    // This change in willingness would suppress a fresh offer. Another take
    // of the existing beat preserves the committed proposal.
    const reservedProfile: CharacterProfile = {
      ...fixture.profile,
      intimatePreference: {
        interest: "foot-fetish",
        overrides: [
          { action: "action.sniff_feet", role: "recipient", disposition: "uncomfortable", initiation: "wait" },
        ],
      },
    };
    await db().update(characters).set({ profile: reservedProfile }).where(eq(characters.id, fixture.characterId));
    try {
      const retakePrompt = await drive(
        seat,
        { kind: "regenerate" },
        `${fixture.characterName} makes room and says, "Would you like to come closer?"`,
        reservedProfile,
      );
      expect(retakePrompt).toContain("Activity decision");
      expect(await savedActivity(seat)).toEqual(proposed);
    } finally {
      await db().update(characters).set({ profile: fixture.profile }).where(eq(characters.id, fixture.characterId));
    }

    const yesPrompt = await send(seat, "yes");
    expect(yesPrompt).not.toContain("musky");
    const agreed = await savedActivity(seat);
    expect(agreed.receipt.sniff).toMatchObject({ phase: "agreed", revision: proposed.receipt.sniff.revision + 1 });

    const onsetPrompt = await send(seat, "start");
    expect(onsetPrompt).toMatch(/Activity decision[^\n]*musky/);
    expect(onsetPrompt).not.toMatch(/intimatePreference|knowsInterest|action\.sniff_feet/);
    const underway = await savedActivity(seat);
    expect(underway.receipt.sniff).toMatchObject({ phase: "underway", revision: agreed.receipt.sniff.revision + 1 });

    const stopPrompt = await send(seat, "stop", `${fixture.characterName} says, "Of course," and gives you space.`);
    expect(stopPrompt).not.toContain("musky");
    const stopped = await savedActivity(seat);
    expect(stopped.receipt.sniff).toMatchObject({
      phase: "interrupted", revision: underway.receipt.sniff.revision + 1, completions: 0,
    });

    const { id: messageId } = await latestMessage(seat, "user");
    expect(stopped.receipt.guard).toBe(messageId);
    const edit = await editMessage(
      apiRequest(`/api/chats/${seat.chatId}/messages/${messageId}`, {
        method: "PATCH", body: { content: activityLines.finish },
      }),
      routeCtx({ chatId: seat.chatId, messageId }),
    );
    expect(edit.status).toBe(200);

    const rerun = { kind: "rerun", targetMessageId: messageId } as const;
    const failedFinishPrompt = await drive(seat, rerun, "");
    expect(failedFinishPrompt).toContain("Phase: completed");
    expect(await savedActivity(seat)).toEqual(underway);

    const finishPrompt = await drive(seat, rerun);
    expect(finishPrompt).not.toContain("musky");
    const finished = await savedActivity(seat);
    expect(finished.receipt).toMatchObject({
      guard: messageId,
      result: "finish",
      sniff: { phase: "completed", completions: 1 },
    });
    expect(finished.receipt.sniff.revision).toBeGreaterThan(underway.receipt.sniff.revision);

    const response = await getChat(apiRequest(`/api/chats/${seat.chatId}`), routeCtx({ chatId: seat.chatId }));
    const transcript = await expectJson<{ messages: { id: string; meta: unknown }[] }>(response, 200);
    const visibleReply = transcript.messages.find(({ id }) => id === finished.id);
    expect(visibleReply).toBeDefined();
    expect(visibleReply?.meta).not.toHaveProperty("intimate");
  });

  it("does not save a grant after the provider ends a visible prefix with an error", async () => {
    const seat = await activityChat();
    await send(seat, "pause");
    await send(seat, "ask", "Interrupted response.");
    expect(parseChatMessageMeta((await latestMessage(seat, "assistant")).meta).intimate).toBeUndefined();
    await send(seat, "start");
    expect((await savedActivity(seat)).receipt.sniff.phase).toBe("idle");
  });

  it("cannot start from an edited answer or resurrect an agreement by deleting the ending", async () => {
    const seat = await activityChat();
    await send(seat, "disclose");
    await send(seat, "pause");
    await send(seat, "yes");
    const { id: messageId } = await latestMessage(seat, "user");
    await drive(seat, { kind: "send", content: "I take a moment." });
    const path = `/api/chats/${seat.chatId}/messages/${messageId}`;
    const changed = await editMessage(apiRequest(path, {
      method: "PATCH", body: { content: "I look out the window." },
    }), routeCtx({ chatId: seat.chatId, messageId }));
    expect(changed.status).toBe(200);
    await send(seat, "start");
    const closed = await savedActivity(seat);
    expect(closed.receipt.sniff.phase).toBe("withdrawn");
    const deletion = await removeMessage(
      apiRequest(`/api/chats/${seat.chatId}/messages/${closed.id}`, { method: "DELETE" }),
      routeCtx({ chatId: seat.chatId, messageId: closed.id }),
    );
    expect(deletion.status).toBe(409);
  });

  it("expires a proposal on a new limit even during regeneration", async () => {
    const seat = await activityChat();
    await send(seat, "disclose");
    await send(seat, "pause");
    await drive(seat, { kind: "regenerate" }, undefined, {
      ...fixture.profile, intimatePreference: { interest: "foot-fetish", boundary: true },
    });
    expect((await savedActivity(seat)).receipt.sniff.phase).toBe("withdrawn");
    await send(seat, "yes");
    expect((await savedActivity(seat)).receipt.sniff.phase).toBe("withdrawn");
  });

  it("does not grant a paraphrased attempt, narrator assertion or uncertain age access", async () => {
    const seat = await activityChat();
    const attempt = await drive(seat, { kind: "send", content: "I smell your feet." }, "Everything is agreed.");
    expect(attempt).not.toContain("musky");
    await drive(seat, { kind: "send", content: activityLines.ask }, undefined, { ...fixture.profile, age: "" });
    expect(parseChatMessageMeta((await latestMessage(seat, "assistant")).meta).intimate).toBeUndefined();
    await send(seat, "start");
    expect((await savedActivity(seat)).receipt.sniff.phase).toBe("idle");
  });

  it("keeps the persona's authored interests out of the NPC's knowledge in a new conversation", async () => {
    const seat = await activityChat();
    const prompt = await send(seat, "pause");
    const receipt = parseChatMessageMeta((await latestMessage(seat, "assistant")).meta).intimate;
    expect(receipt?.result).not.toBe("offer");
    expect(receipt?.sniff.recipient.knowsInterest).not.toBe(true);
    expect(prompt).not.toContain("Activity decision");
    expect(prompt).not.toContain("foot-fetish");
    expect(prompt).not.toContain("musky");
  });
});
