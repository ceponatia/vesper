import { and, desc, eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { PATCH as patchCharacter } from "@/app/api/characters/[id]/route";
import { GET as getChat, POST as postChat } from "@/app/api/chats/[chatId]/route";
import { DELETE as removeMessage, PATCH as editMessage } from "@/app/api/chats/[chatId]/messages/[messageId]/route";
import { PATCH as patchPersona } from "@/app/api/personas/[id]/route";
import { activityLines, chatActivityViewSchema, type ActivityLine, type ChatActivityView } from "@/contracts/turns/chat-intimate";
import { parseChatMessageMeta } from "@/contracts/turns/chat-message-meta";
import type { PersonaProfile } from "@/contracts/players/persona-profile";
import { characterProfileSchema, type CharacterProfile } from "@/contracts/world/profile";
import { resetRateLimits } from "@/server/api";
import { characterChatMessages, characterChats, db, personas } from "@/server/db";
import {
  apiRequest,
  drainStream,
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
      if (replay.reply === "Interrupted response." || replay.reply === "Incomplete response.") {
        input.onCompletion?.({
          provider: "featherless", modelId: "fixture", finishReason: replay.reply === "Interrupted response." ? "error" : "length", attempts: 1,
          rawTextLength: replay.reply.length, visibleTextLength: replay.reply.length, visibleTextChars: 20,
        });
      }
    },
  };
});

const ready = await probeIntegrationDb("chat-intimate.int.test", "character_chats");
let fixture = emptyChatFixture();
let personaId = "";

async function saveCharacterProfile(profile: Partial<CharacterProfile>) {
  const id = fixture.characterId;
  const response = await patchCharacter(apiRequest(`/api/characters/${id}`, {
    method: "PATCH", body: { profile },
  }), routeCtx({ id }));
  const { character } = await expectJson<{ character: { profile: unknown } }>(response, 200);
  return characterProfileSchema.parse(character.profile);
}

async function savePersonaProfile(profile: Partial<PersonaProfile>) {
  const response = await patchPersona(apiRequest(`/api/personas/${personaId}`, {
    method: "PATCH", body: { profile },
  }), routeCtx({ id: personaId }));
  const { persona } = await expectJson<{ persona: { profile: PersonaProfile } }>(response, 200);
  expect(persona.profile).toMatchObject(profile);
}

beforeAll(async () => {
  if (!ready) return;
  fixture = await seedChatFixture({ slug: "activity-pilot", userName: auth.user.name });
  auth.user.id = fixture.userId;
  fixture.profile = await saveCharacterProfile({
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
  const [persona] = await db().insert(personas).values({
    ownerId: fixture.userId,
    title: "Morgan",
    name: "Morgan",
  }).returning({ id: personas.id });
  if (!persona) throw new Error("Failed to create the activity pilot persona");
  personaId = persona.id;
  await savePersonaProfile({ age: "30", speciesId: "human", intimatePreference: { interest: "foot-fetish" } });
});

beforeEach(() => resetRateLimits());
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
  profile?: CharacterProfile,
) {
  replay.reply = reply;
  const call = replay.prompts.length;
  let streamed = "";
  if (profile) {
    const result = await submitChatMessage({
      chatId: seat.chatId,
      memoryGroupId: seat.memoryGroupId,
      character: { id: fixture.characterId, name: fixture.characterName, profile },
      ...options,
    });
    if (!result.ok) throw new Error(`Exchange rejected: ${result.code}`);
    for await (const chunk of result.stream) streamed += chunk;
  } else {
    const { targetMessageId, ...body } = options;
    const response = await postChat(apiRequest(`/api/chats/${seat.chatId}`, {
      body: { ...body, messageId: targetMessageId },
    }), routeCtx({ chatId: seat.chatId }));
    streamed = await drainStream(response);
    expect(response.status, streamed).toBe(200);
  }
  expect(replay.prompts).toHaveLength(call + 1);
  if (reply) expect(streamed).toContain(reply);
  return replay.prompts[call] ?? "";
}

const send = (seat: ChatSeat, line: ActivityLine, reply?: string) =>
  drive(seat, { kind: "send", content: activityLines[line] }, reply);

async function readChat(seat: ChatSeat) {
  const response = await getChat(apiRequest(`/api/chats/${seat.chatId}`), routeCtx({ chatId: seat.chatId }));
  return expectJson<{
    chat: { activity?: unknown };
    messages: { id: string; content: string; meta: unknown }[];
  }>(response, 200);
}

async function expectChoices(seat: ChatSeat, status: ChatActivityView["status"], ...choices: ActivityLine[]) {
  const transcript = await readChat(seat);
  const activity = chatActivityViewSchema.parse(transcript.chat.activity);
  expect(activity).toMatchObject({ status, focus: "sniff", choices: expect.arrayContaining(choices) });
  return { ...transcript, activity };
}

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
  it("plays the saved character's offer through the chat choices and preserves or recalculates it on replay", async () => {
    const seat = await activityChat();
    await expectChoices(seat, "ready", "disclose", "pause");
    const disclosurePrompt = await send(seat, "disclose");
    expect(disclosurePrompt).not.toContain("musky");
    const disclosed = await savedActivity(seat);
    expect(disclosed.receipt.sniff).toMatchObject({
      phase: "idle",
      actor: { knowsInterest: false },
      recipient: { knowsInterest: true },
    });
    await expectChoices(seat, "shared", "pause");

    const proposalPrompt = await send(seat, "pause", `${fixture.characterName} says, "You can come closer if you’d like."`);
    expect(proposalPrompt).toContain("Activity decision");
    expect(proposalPrompt).toContain("Phase: pending");
    expect(proposalPrompt).not.toContain("musky");
    const proposed = await savedActivity(seat);
    expect(proposed.receipt).toMatchObject({
      result: "offer",
      sniff: { phase: "pending", proposer: fixture.characterId, revision: disclosed.receipt.sniff.revision + 1 },
    });
    const { activity: offerView } = await expectChoices(seat, "offered", "yes", "stop");

    // This change in willingness would suppress a fresh offer. Another take
    // of the existing beat preserves the committed proposal.
    await saveCharacterProfile({
      intimatePreference: {
        interest: "foot-fetish",
        overrides: [
          { action: "action.sniff_feet", role: "recipient", disposition: "uncomfortable", initiation: "wait" },
        ],
      },
    });
    try {
      const retake = `${fixture.characterName} makes room and says, "Would you like to come closer?"`;
      const retakePrompt = await drive(seat, { kind: "regenerate" }, retake);
      expect(retakePrompt).toContain("Activity decision");
      expect(await savedActivity(seat)).toEqual(proposed);
      const transcript = await readChat(seat);
      expect(transcript.chat.activity).toEqual(offerView);
      expect(transcript.messages.find(({ id }) => id === proposed.id)?.content).toBe(retake);
    } finally {
      await saveCharacterProfile({ intimatePreference: fixture.profile.intimatePreference });
    }

    const yesPrompt = await send(seat, "yes");
    expect(yesPrompt).not.toContain("musky");
    const agreed = await savedActivity(seat);
    expect(agreed.receipt.sniff).toMatchObject({ phase: "agreed", revision: proposed.receipt.sniff.revision + 1 });
    await expectChoices(seat, "agreed", "start", "stop");

    const onsetPrompt = await send(seat, "start");
    expect(onsetPrompt).toMatch(/Activity decision[^\n]*musky/);
    expect(onsetPrompt).not.toMatch(/intimatePreference|knowsInterest|action\.sniff_feet/);
    const underway = await savedActivity(seat);
    expect(underway.receipt.sniff).toMatchObject({ phase: "underway", revision: agreed.receipt.sniff.revision + 1 });
    const ongoingTranscript = await expectChoices(seat, "underway", "finish", "stop");
    expect(ongoingTranscript.messages.find(({ id }) => id === underway.id)).toBeDefined();
    expect(JSON.stringify(ongoingTranscript)).not.toMatch(/"(?:intimate|intimatePreference|knowsInterest|scent)"|musky/);

    const stopPrompt = await send(seat, "stop", `${fixture.characterName} says, "Of course," and gives you space.`);
    expect(stopPrompt).not.toContain("musky");
    const stopped = await savedActivity(seat);
    expect(stopped.receipt.sniff).toMatchObject({
      phase: "interrupted", revision: underway.receipt.sniff.revision + 1, completions: 0,
    });
    const { activity: stoppedView } = await expectChoices(seat, "stopped");
    expect(stoppedView.choices).not.toContain("start");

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

    const transcript = await expectChoices(seat, "completed");
    const visibleReply = transcript.messages.find(({ id }) => id === finished.id);
    expect(visibleReply).toBeDefined();
    expect(visibleReply?.meta).not.toHaveProperty("intimate");
  });

  it("keeps a saved refusal in effect and hides the refused request from the choices", async () => {
    await saveCharacterProfile({ intimatePreference: { interest: "foot-fetish", disposition: "repulsed" } });
    try {
      const seat = await activityChat();
      await send(seat, "pause");
      await expectChoices(seat, "seated", "ask");
      await send(seat, "ask", `${fixture.characterName} says, "No, I’d rather just talk."`);
      const refusal = await savedActivity(seat);
      expect(refusal.receipt).toMatchObject({ result: "decline", sniff: { phase: "declined", recipient: { refused: true } } });
      const { activity: refusalView } = await expectChoices(seat, "declined");
      expect(refusalView.choices).not.toContain("ask");

      // Changing the sheet after the conversation established a refusal cannot undo that refusal.
      await saveCharacterProfile({ intimatePreference: fixture.profile.intimatePreference });
      const repeated = await send(seat, "ask");
      expect(repeated).not.toContain("musky");
      expect((await savedActivity(seat)).receipt.sniff).toEqual(refusal.receipt.sniff);
      expect((await readChat(seat)).chat.activity).toEqual(refusalView);
    } finally {
      await saveCharacterProfile({ intimatePreference: fixture.profile.intimatePreference });
    }
  });

  it("omits activity choices and admits no action when the saved persona has no age", async () => {
    const seat = await activityChat();
    await expectChoices(seat, "ready", "disclose");
    await savePersonaProfile({ age: "" });
    try {
      expect((await readChat(seat)).chat.activity).toBeUndefined();
      const prompt = await send(seat, "ask");
      expect(prompt).not.toContain("musky");
      expect(parseChatMessageMeta((await latestMessage(seat, "assistant")).meta).intimate).toBeUndefined();
      expect((await readChat(seat)).chat.activity).toBeUndefined();
    } finally {
      await savePersonaProfile({ age: "30" });
    }
  });

  it.each(["Interrupted response.", "Incomplete response."])("withholds a grant on an incomplete provider reply (%s)", async (partial) => {
    const seat = await activityChat();
    await send(seat, "pause");
    await send(seat, "ask", partial);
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
    await drive(seat, { kind: "send", content: "I have no plans tomorrow." });
    await expectChoices(seat, "agreed", "start", "stop");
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

  it("treats a plain-language withdrawal as binding even if the reply claims completion", async () => {
    const seat = await activityChat();
    await send(seat, "pause");
    await send(seat, "ask");
    await send(seat, "start");
    await expectChoices(seat, "underway", "stop");
    await drive(seat, { kind: "send", content: "Please don't!" }, "They continue and finish.");
    await expectChoices(seat, "stopped");
    expect((await savedActivity(seat)).receipt.sniff).toMatchObject({ phase: "interrupted", completions: 0 });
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
