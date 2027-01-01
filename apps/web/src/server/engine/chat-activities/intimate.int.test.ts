import { and, desc, eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { PATCH as patchCharacter } from "@/app/api/characters/[id]/route";
import { GET as getChat, POST as postChat } from "@/app/api/chats/[chatId]/route";
import { DELETE as removeMessage, PATCH as editMessage } from "@/app/api/chats/[chatId]/messages/[messageId]/route";
import { PATCH as selectTake } from "@/app/api/chats/[chatId]/messages/[messageId]/take/route";
import { PATCH as changePlayer } from "@/app/api/chats/[chatId]/player-state/route";
import { POST as stopReply } from "@/app/api/chats/[chatId]/stop/route";
import { PATCH as patchPersona } from "@/app/api/personas/[id]/route";
import { activityLines, chatActivityViewSchema, type ActivityLine, type ChatActivityView } from "@/contracts/turns/chat-intimate";
import { parseChatMessageMeta } from "@/contracts/turns/chat-message-meta";
import type { PersonaProfile } from "@/contracts/players/persona-profile";
import { characterProfileSchema, type CharacterProfile } from "@/contracts/world/profile";
import { resetRateLimits } from "@/server/api";
import { characterChatMessages, characterChats, characterChatState, db, episodes, facts, personas } from "@/server/db";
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
import { submitChatMessage } from "../chat-pipeline";
import { replyTakesSchema } from "../chat-reply-store";
import { editChatState } from "../chat-state/edit";
import type { SubmitChatMessageInput } from "../chat-turn-types";

const auth = vi.hoisted(() => ({ user: { id: "", email: "", name: "Activity Pilot", role: "admin" as const } }));
vi.mock("@/server/auth", async () => (await import("@/server/test-support")).routeAuthModule(auth));

const replay = vi.hoisted(() => ({
  prompts: [] as string[],
  reply: "",
  natural: false,
  finishReason: undefined as string | undefined,
  onStream: undefined as (() => Promise<void>) | undefined,
}));
vi.mock("./activity-release", () => ({ naturalActivitiesEnabled: () => replay.natural }));

// Drive the production coordinator, stream and settlement against Postgres.
// Only the narrator output is replayed. The remaining AI legs use AI_FAKE.
vi.mock("../character-chat", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../character-chat")>();
  return {
    ...actual,
    streamCharacterChat: async function* (input: Parameters<typeof actual.streamCharacterChat>[0]) {
      replay.prompts.push([input.system, ...input.history.map(({ content }) => content)].join("\n"));
      const { reply, onStream } = replay;
      const finishReason = replay.finishReason ?? (reply === "Interrupted response." ? "error"
        : reply === "Incomplete response." ? "length" : undefined);
      replay.onStream = undefined;
      replay.finishReason = undefined;
      if (reply) yield reply;
      await onStream?.();
      if (finishReason) {
        input.onCompletion?.({
          provider: "featherless", modelId: "fixture", finishReason, attempts: 1,
          rawTextLength: reply.length, visibleTextLength: reply.length, visibleTextChars: reply.replace(/\s/gu, "").length,
        });
      }
    },
  };
});

const ready = await probeIntegrationDb("chat-intimate.int.test", "character_chats");
let fixture = emptyChatFixture();
let personaId = "";
let fakeRouteElapsedMs = 0;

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

beforeEach(() => {
  resetRateLimits();
  replay.natural = false;
  replay.finishReason = undefined;
  replay.onStream = undefined;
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
    const started = performance.now();
    const response = await postChat(apiRequest(`/api/chats/${seat.chatId}`, {
      body: { ...body, messageId: targetMessageId },
    }), routeCtx({ chatId: seat.chatId }));
    streamed = await drainStream(response);
    fakeRouteElapsedMs += performance.now() - started;
    expect(response.status, streamed).toBe(200);
  }
  expect(replay.prompts).toHaveLength(call + 1);
  if (reply) expect(streamed).toContain(reply);
  return replay.prompts[call] ?? "";
}

function measureFakeRouteReplay(caseName: string) {
  const started = fakeRouteElapsedMs;
  const initialCalls = replay.prompts.length;
  return () => {
    const narratorCalls = replay.prompts.length - initialCalls;
    const routeMs = Math.round(fakeRouteElapsedMs - started);
    console.info(`[D-521 fake route replay] ${caseName}: ${narratorCalls} narrator replay calls, ${routeMs} ms total POST and stream drain`);
  };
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
  const [row] = await db().select({
    id: characterChatMessages.id,
    meta: characterChatMessages.meta,
    takes: characterChatMessages.takes,
  })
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

const invitationQuestion = '“Would you like to come close and smell my bare feet without touching them?”';
const invitation = `She smiles.\n\n${invitationQuestion}`;
const grant = 'She nods.\n\n“Yes, you can come close and smell my bare feet without touching them.”';
const anotherGrant = 'She smiles.\n\n“Of course, you may come close and smell my bare feet without touching them.”';

async function offeredActivity(seat: ChatSeat) {
  await send(seat, "disclose");
  const disclosure = (await latestMessage(seat, "user")).id;
  await send(seat, "pause", invitation);
  expect((await savedActivity(seat)).receipt).toMatchObject({ result: "offer", proof: expect.any(Object) });
  await expectChoices(seat, "offered", "yes");
  return disclosure;
}

async function askForActivity(seat: ChatSeat) {
  await send(seat, "pause");
  await send(seat, "ask", grant);
  const committed = await savedActivity(seat);
  expect(committed.receipt).toMatchObject({ result: "accept", proof: expect.any(Object) });
  await expectChoices(seat, "agreed", "start");
  return committed;
}

async function expectNoActivityAccess(seat: ChatSeat) {
  const transcript = await readChat(seat);
  if (transcript.chat.activity !== undefined) {
    const activity = chatActivityViewSchema.parse(transcript.chat.activity);
    expect(["offered", "agreed", "underway", "completed", "discussion"]).not.toContain(activity.status);
    expect(activity.choices).not.toContain("start");
  }
  expect(JSON.stringify(transcript)).not.toMatch(/"(?:intimate|proof|scent|knowsInterest)"|musky/);
}

async function expectNoStart(seat: ChatSeat) {
  expect(await send(seat, "start")).not.toContain("musky");
  const receipt = parseChatMessageMeta((await latestMessage(seat, "assistant")).meta).intimate;
  expect(["agreed", "underway", "completed"]).not.toContain(receipt?.sniff.phase);
  expect(receipt?.scent).toBeUndefined();
  await expectNoActivityAccess(seat);
}

describe.runIf(ready)("guarded natural Chat activity decisions", () => {
  beforeEach(() => { replay.natural = true; });

  describe("initiative during ordinary conversation", () => {
    const preference = {
      interest: "foot-fetish",
      acceptance: "accepting",
      overrides: [{ action: "action.sniff_feet", role: "recipient", disposition: "enjoying" }],
    } satisfies CharacterProfile["intimatePreference"];

    beforeEach(async () => {
      await savePersonaProfile({ intimatePreference: null });
      await saveCharacterProfile({ intimatePreference: preference });
    });

    afterEach(async () => {
      await saveCharacterProfile({ traits: fixture.profile.traits, intimatePreference: fixture.profile.intimatePreference });
      await savePersonaProfile({ intimatePreference: { interest: "foot-fetish" } });
    });

    const say = (seat: ChatSeat, content: string, reply?: string) => drive(seat, { kind: "send", content }, reply);

    async function stageMovie(seat: ChatSeat) {
      for (const content of ["I sit beside you on the couch.", "We’re alone.", "We watch the movie."]) {
        expect(await say(seat, content)).not.toContain("Activity decision");
      }
    }

    async function expectQuietCredits(seat: ChatSeat) {
      expect(await say(seat, "The credits roll.")).not.toContain("Make one invitation");
      expect((await savedActivity(seat)).receipt.result).not.toBe("offer");
      await expectNoActivityAccess(seat);
    }

    it("learns the player's interest and offers at the credits, with a single answer window", async () => {
      const seat = await activityChat();
      expect((await readChat(seat)).chat.activity).toBeUndefined();
      await say(seat, "I like feet.");
      const disclosed = await savedActivity(seat);
      const { id: disclosure } = await latestMessage(seat, "user");
      expect(disclosed.receipt).toMatchObject({
        disclosure,
        sniff: { phase: "idle", recipient: { knowsInterest: true } },
        proof: { interest: { id: disclosure } },
      });

      const pulseTrace = async () => {
        const [row] = await db().select({ trace: characterChatState.lastPulseTrace }).from(characterChatState)
          .where(and(eq(characterChatState.chatId, seat.chatId), eq(characterChatState.characterId, fixture.characterId)));
        return row?.trace;
      };
      expect(await pulseTrace()).not.toHaveProperty("diagnostic", "chat_state.pulse.degraded");
      expect(await say(seat, "I smile at the opening titles.")).not.toContain("Activity decision");
      expect(await pulseTrace()).toHaveProperty("diagnostic", "chat_state.pulse.degraded");
      await stageMovie(seat);

      const prompt = await say(seat, "The credits roll.", invitation);
      expect(prompt).toContain("Make one invitation");
      const proposed = await savedActivity(seat);
      expect(proposed.receipt).toMatchObject({
        result: "offer",
        sniff: { phase: "pending", proposer: fixture.characterId, scope: { actor: personaId, recipient: fixture.characterId } },
      });
      const reloaded = await expectChoices(seat, "offered", "yes", "stop");
      expect(reloaded.messages.find(message => message.id === proposed.id)?.content).toBe(invitation);

      await saveCharacterProfile({
        intimatePreference: { ...preference, overrides: [
          { action: "action.sniff_feet", role: "recipient", disposition: "uncomfortable", initiation: "wait" },
        ] },
      });
      const retake = invitation.replace("She smiles.", "She tilts her head.");
      expect(await drive(seat, { kind: "regenerate" }, retake)).toContain("Make one invitation");
      expect(await savedActivity(seat)).toMatchObject({
        id: proposed.id,
        receipt: { result: "offer", guard: proposed.receipt.guard, sniff: proposed.receipt.sniff },
      });
      const afterRetake = await expectChoices(seat, "offered", "yes", "stop");
      expect(afterRetake.messages.find(message => message.id === proposed.id)?.content).toBe(retake);
      await saveCharacterProfile({ intimatePreference: preference });

      await say(seat, "Not yet.");
      expect((await savedActivity(seat)).receipt.sniff.actor.refused).toBe(false);
      await expectQuietCredits(seat);
      await say(seat, "We watch another movie.");
      await expectQuietCredits(seat);
      await say(seat, "Could I smell your feet?", grant);
      await expectChoices(seat, "agreed", "start");
      await say(seat, "I lean in to smell your feet.");
      await expectChoices(seat, "underway", "stop");
      await say(seat, "I finish up. I sit back.");
      await expectChoices(seat, "completed");
      expect((await savedActivity(seat)).receipt.proof?.awaitPlayerRequest).toBeUndefined();
    });

    it("leaves a later opening alone after a refusal", async () => {
      const seat = await activityChat();
      await offeredActivity(seat);
      await say(seat, "No, thanks.");
      expect((await savedActivity(seat)).receipt.sniff.actor.refused).toBe(true);
      await expectQuietCredits(seat);
      await say(seat, "We watch another movie.");
      await expectQuietCredits(seat);
      await say(seat, "Could I smell your feet?", "She changes the subject.");
      await expectNoActivityAccess(seat);
      await say(seat, "We watch another movie.");
      await expectQuietCredits(seat);
    });

    it("keeps a deferred invitation closed after a failed reply and prompt deletion", async () => {
      const seat = await activityChat();
      await offeredActivity(seat);
      replay.finishReason = "error";
      await say(seat, "Maybe later.", "");
      const { id: messageId } = await latestMessage(seat, "user");
      const deleted = await removeMessage(
        apiRequest(`/api/chats/${seat.chatId}/messages/${messageId}`, { method: "DELETE" }),
        routeCtx({ chatId: seat.chatId, messageId }),
      );
      expect(deleted.status).toBe(200);
      await expectNoActivityAccess(seat);
      await say(seat, "I look up.");
      await stageMovie(seat);
      await expectQuietCredits(seat);
      expect((await savedActivity(seat)).receipt.sniff.actor.refused).toBe(false);
    });

    it("does not ask again after a change of subject or invent a personal refusal", async () => {
      const seat = await activityChat();
      await offeredActivity(seat);
      await say(seat, "What did you think of the ending?");
      expect((await savedActivity(seat)).receipt).toMatchObject({
        proof: { awaitPlayerRequest: true }, sniff: { actor: { refused: false } },
      });
      await expectNoActivityAccess(seat);
      await say(seat, "We watch another movie.");
      await expectQuietCredits(seat);
    });

    it("answers a movie-credits offer in ordinary words and withdraws after a quiet continuation", async () => {
      const seat = await activityChat();
      const report = measureFakeRouteReplay("typed movie credits");
      await say(seat, "I like feet.");
      await stageMovie(seat);

      expect(await say(seat, "The credits roll.", invitation)).toContain("Make one invitation");
      const proposed = await savedActivity(seat);
      const retake = invitation.replace("She smiles.", "She takes a breath.");
      expect(await drive(seat, { kind: "regenerate" }, retake)).toContain("Make one invitation");
      const reloaded = await expectChoices(seat, "offered", "yes");
      expect(reloaded.messages.find(message => message.id === proposed.id)?.content).toBe(retake);
      expect((await savedActivity(seat)).receipt.sniff).toEqual(proposed.receipt.sniff);

      expect(await say(seat, "Yes, please.", '“All right.”')).not.toContain("musky");
      const agreed = (await savedActivity(seat)).receipt;
      expect(agreed).toMatchObject({ result: "accept", sniff: { phase: "agreed", completions: 0 } });
      expect(agreed.scent).toBeUndefined();
      await expectChoices(seat, "agreed", "start");

      expect(await say(seat, "I lean in to smell your feet.")).toMatch(/Activity decision[^\n]*musky/);
      const started = await savedActivity(seat);
      expect(started.receipt).toMatchObject({ result: "start", sniff: { phase: "underway" } });
      expect(await say(seat, "I stay quiet.")).toContain("Continue only the established action");
      const continued = (await savedActivity(seat)).receipt;
      expect(continued.result).toBe("continue");
      expect(continued.sniff).toEqual(started.receipt.sniff);
      expect(continued.proof?.authority.at(-2)?.reply.id).toBe(started.id);
      expect(continued.proof?.authority.at(-2)).toEqual(started.receipt.proof?.current);
      await expectChoices(seat, "underway", "stop");

      expect(await say(seat, "Please stop.", '“Of course.”')).not.toContain("musky");
      const stopped = (await savedActivity(seat)).receipt;
      expect(stopped).toMatchObject({ result: "stop", sniff: { phase: "interrupted", completions: 0 } });
      expect(stopped.scent).toBeUndefined();
      await expectChoices(seat, "stopped");
      await expectNoActivityAccess(seat);
      report();
    });

    it.each([
      { style: "typed", ask: "Could I smell your feet?", start: "I lean in to smell your feet.",
        finish: "I finish up. I sit back.", discuss: "Can we talk about a footjob?" },
      { style: "drafted", ask: activityLines.ask, start: activityLines.start,
        finish: activityLines.finish, discuss: activityLines.footjob },
    ])("requires a fresh $style request after privacy and keeps the later discussion separate", async ({ style, ask, start, finish, discuss }) => {
      await saveCharacterProfile({ intimatePreference: { ...preference, overrides: [
        ...preference.overrides,
        { action: "action.footjob", role: "actor", disposition: "enjoying" },
      ] } });
      const seat = await activityChat();
      const report = measureFakeRouteReplay(`${style} bed scene`);
      await say(seat, "I sit beside you on the bed.", "She makes room beside her.");
      expect(await say(seat, ask, '“Let’s wait until we have some privacy.”')).not.toContain("musky");
      const conditional = (await savedActivity(seat)).receipt;
      expect(conditional).toMatchObject({ result: "conditional", sniff: { phase: "pending", condition: "privacy" } });
      await expectChoices(seat, "conditional", "ask");

      await say(seat, "We are alone now.", "She lowers her voice.");
      const { id: privacy } = await latestMessage(seat, "user");
      expect(await say(seat, start)).not.toContain("musky");
      expect((await savedActivity(seat)).receipt).toMatchObject({
        sniff: conditional.sniff,
        proof: { context: { privacy: { id: privacy } } },
      });

      expect(await say(seat, ask, grant)).not.toContain("musky");
      expect((await savedActivity(seat)).receipt).toMatchObject({ result: "accept", sniff: { phase: "agreed" } });
      await expectChoices(seat, "agreed", "start");
      expect(await say(seat, start)).toMatch(/Activity decision[^\n]*musky/);
      expect((await savedActivity(seat)).receipt).toMatchObject({ result: "start", sniff: { phase: "underway" } });
      expect(await say(seat, finish)).not.toContain("musky");
      const completed = (await savedActivity(seat)).receipt;
      expect(completed).toMatchObject({ result: "finish", sniff: { phase: "completed", completions: 1 } });
      await expectChoices(seat, "completed");

      expect(await say(seat, discuss, '“Yes, we can talk about a footjob.”')).toContain("Agree only to discuss it");
      expect((await savedActivity(seat)).receipt).toMatchObject({
        result: "accept", focus: "footjob", sniff: completed.sniff,
        footjob: { phase: "agreed", completions: 0, scope: { actor: fixture.characterId, recipient: personaId } },
      });
      expect(await say(seat, start)).not.toContain("musky");
      const afterDiscussion = (await savedActivity(seat)).receipt;
      expect(afterDiscussion.sniff).toEqual(completed.sniff);
      expect(afterDiscussion.footjob).toMatchObject({ phase: "agreed", completions: 0 });
      const transcript = await readChat(seat);
      const activity = chatActivityViewSchema.parse(transcript.chat.activity);
      expect(activity).toMatchObject({ status: "discussion", focus: "footjob" });
      expect(activity.choices).not.toContain("start");
      expect(JSON.stringify(transcript)).not.toMatch(/"(?:intimate|proof|scent|knowsInterest)"|musky/);
      report();
    });

    it.each([
      { kind: "competing question", reply: `${invitation}\n\n“Would you like a drink?”` },
      { kind: "private thought", reply: `*She imagines saying, ${invitationQuestion}*` },
    ])("keeps a $kind at the credits from authorizing a short answer", async ({ reply }) => {
      const seat = await activityChat();
      await say(seat, "I like feet.");
      await stageMovie(seat);
      expect(await say(seat, "The credits roll.", reply)).toContain("Make one invitation");
      expect((await savedActivity(seat)).receipt.result).toBe("ask");
      await say(seat, "Yes, please.", '“All right.”');
      const start = await say(seat, "I lean in to smell your feet.");
      expect(start).not.toContain("musky");
      expect((await savedActivity(seat)).receipt.sniff.phase).not.toBe("underway");
      await expectNoActivityAccess(seat);
    });

    it("withholds typed activity authority when the saved persona's age is unknown", async () => {
      const seat = await activityChat();
      await savePersonaProfile({ age: "" });
      try {
        await say(seat, "I sit beside you on the bed.");
        await say(seat, "We are alone now.");
        const prompt = await say(seat, "Could I smell your feet?", grant);
        expect(prompt).not.toMatch(/Activity decision|musky/);
        expect(parseChatMessageMeta((await latestMessage(seat, "assistant")).meta).intimate).toBeUndefined();
        expect((await readChat(seat)).chat.activity).toBeUndefined();
      } finally {
        await savePersonaProfile({ age: "30" });
      }
    });

    it("lets a low-confidence NPC answer a request and records feedback only for the speaker", async () => {
      await saveCharacterProfile({ traits: [{ id: "temperament.confidence", value: -70, source: "manual" }] });
      const seat = await activityChat();
      await say(seat, "I like feet.");
      await stageMovie(seat);
      await expectQuietCredits(seat);

      await say(seat, "Could I smell your feet?", grant);
      await expectChoices(seat, "agreed", "start");
      await say(seat, "I lean in to smell your feet.");
      await expectChoices(seat, "underway", "finish", "stop");
      await say(seat, "I finish and sit back.");
      const completed = (await savedActivity(seat)).receipt;
      expect(completed.sniff).toMatchObject({ phase: "completed", completions: 1 });
      expect(completed.sniff.actor.experience).toBeUndefined();

      await say(seat, "I liked that.");
      const reflected = (await savedActivity(seat)).receipt;
      expect(reflected.sniff.actor).toEqual({ ...completed.sniff.actor, experience: "positive" });
      expect(reflected.sniff.recipient).toEqual(completed.sniff.recipient);
      expect(reflected.footjob).toEqual(completed.footjob);
    });

    it("leaves a quiet beat after a movie question editable as ordinary dialogue", async () => {
      const seat = await activityChat();
      await say(seat, "I like feet.");
      await stageMovie(seat);
      await say(seat, "I look up.", "“What did you think of the movie?”");
      await expectQuietCredits(seat);
      const { id: messageId } = await latestMessage(seat, "assistant");
      const response = await editMessage(apiRequest(`/api/chats/${seat.chatId}/messages/${messageId}`, {
        method: "PATCH", body: { content: "She waits for my answer." },
      }), routeCtx({ chatId: seat.chatId, messageId }));
      expect(response.status).toBe(200);
    });

    it("retains an ask-first answer when the later permission to volunteer is edited away", async () => {
      const seat = await activityChat();
      await offeredActivity(seat);
      await say(seat, "Please always ask me first.");
      expect((await savedActivity(seat)).receipt.proof?.askFirst).toBeDefined();
      await say(seat, "We watch another movie.");
      await expectQuietCredits(seat);
      await say(seat, "You no longer have to ask me first.");
      const { id: messageId } = await latestMessage(seat, "user");
      await say(seat, "We watch another movie.");
      await say(seat, "The credits roll.", invitation);
      await expectChoices(seat, "offered", "yes");
      const edit = await editMessage(apiRequest(`/api/chats/${seat.chatId}/messages/${messageId}`, {
        method: "PATCH", body: { content: "I smile." },
      }), routeCtx({ chatId: seat.chatId, messageId }));
      expect(edit.status).toBe(200);
      await expectNoActivityAccess(seat);
      await say(seat, "We watch another movie.");
      await expectQuietCredits(seat);
    });

    it("distinguishes a question, a retracted interest, and a standing ask-first preference", async () => {
      const seat = await activityChat();
      for (const content of ["Do I like feet?", "I smile at the opening titles."]) {
        expect(await say(seat, content)).not.toContain("Activity decision");
        expect(parseChatMessageMeta((await latestMessage(seat, "assistant")).meta).intimate).toBeUndefined();
      }
      await say(seat, "I like feet.");
      await stageMovie(seat);
      expect(await say(seat, "The credits roll. Did you like the movie?")).not.toContain("Make one invitation");
      await expectNoActivityAccess(seat);
      await say(seat, "We watch another movie.");
      await say(seat, "I don’t like feet anymore.");
      const retracted = (await savedActivity(seat)).receipt;
      expect(retracted.disclosure).toBeUndefined();
      expect(retracted.proof?.interest).toBeUndefined();
      expect(retracted.sniff.recipient.knowsInterest).toBe(false);
      await expectQuietCredits(seat);

      await say(seat, "I like feet.");
      await say(seat, "Please always ask me first.");
      const { id: askFirst } = await latestMessage(seat, "user");
      await say(seat, "We watch another movie.");
      await expectQuietCredits(seat);
      expect((await savedActivity(seat)).receipt).toMatchObject({
        sniff: { recipient: { knowsInterest: true } },
        proof: { askFirst: { id: askFirst } },
      });
    });
  });

  it("keeps a visible invitation and its immediate acknowledged answer usable after reload", async () => {
    const seat = await activityChat();
    await offeredActivity(seat);
    expect(await send(seat, "yes", '“All right.”')).not.toContain("musky");
    const accepted = await savedActivity(seat);
    expect(accepted.receipt).toMatchObject({ result: "accept", proof: expect.any(Object) });
    await expectChoices(seat, "agreed", "start");
    expect(await send(seat, "start")).toMatch(/Activity decision[^\n]*musky/);
    expect((await savedActivity(seat)).receipt).toMatchObject({ result: "start", sniff: { phase: "underway" } });
    const transcript = await expectChoices(seat, "underway", "stop");
    expect(JSON.stringify(transcript)).not.toMatch(/"(?:intimate|proof|scent|knowsInterest)"|musky/);
  });

  it("retracts a changed answer's shared memory without refiling it or reusing its authority", async () => {
    const seat = await activityChat();
    await offeredActivity(seat);
    await send(seat, "yes", '“All right.”');
    await expectChoices(seat, "agreed", "start");
    const { id: anchor } = await savedActivity(seat);
    const { id: messageId } = await latestMessage(seat, "user");
    await drive(seat, { kind: "send", content: "I have no plans tomorrow." });
    await expectChoices(seat, "agreed", "start");
    // Simulate a leftover shared-memory projection of the protected exchange.
    await db().insert(episodes).values({
      chatMemoryGroupId: seat.memoryGroupId, turnNumber: 3, sourceMessageId: anchor, summary: "The player answered.",
    });
    await db().insert(facts).values({
      chatMemoryGroupId: seat.memoryGroupId, sourceMessageId: anchor, kind: "fact",
      subjectName: "morgan", text: "Morgan accepted.",
    });
    const path = `/api/chats/${seat.chatId}/messages/${messageId}`;
    const changed = await editMessage(apiRequest(path, {
      method: "PATCH", body: { content: "Sure, I'd like that." },
    }), routeCtx({ chatId: seat.chatId, messageId }));
    expect(await expectJson(changed, 200)).toMatchObject({ id: messageId, continuity: { memory: "reconciled" } });
    const [remainingEpisodes, activeFacts] = await Promise.all([
      db().select({ id: episodes.id }).from(episodes).where(eq(episodes.sourceMessageId, anchor)),
      db().select({ id: facts.id }).from(facts)
        .where(and(eq(facts.sourceMessageId, anchor), eq(facts.status, "active"))),
    ]);
    expect(remainingEpisodes).toEqual([]);
    expect(activeFacts).toEqual([]);
    await expectNoActivityAccess(seat);
    await expectNoStart(seat);
  });

  it.each(["deleted", "assigned to the assistant"])("revokes an accepted offer whose disclosure is %s", async (change) => {
    const seat = await activityChat();
    const messageId = await offeredActivity(seat);
    await send(seat, "yes", '“All right.”');
    await expectChoices(seat, "agreed", "start");
    if (change === "deleted") {
      const deleted = await removeMessage(
        apiRequest(`/api/chats/${seat.chatId}/messages/${messageId}`, { method: "DELETE" }),
        routeCtx({ chatId: seat.chatId, messageId }),
      );
      expect(deleted.status).toBe(200);
    } else {
      // The edit API cannot reassign a speaker. Exercise a mismatched saved row.
      await db().update(characterChatMessages).set({ role: "assistant" })
        .where(and(eq(characterChatMessages.chatId, seat.chatId), eq(characterChatMessages.id, messageId)));
    }
    await expectNoActivityAccess(seat);
    await expectNoStart(seat);
  });

  it.each(["before onset", "during onset", "during regeneration"])("revokes permission when the displayed grant changes %s", async (when) => {
    const seat = await activityChat();
    const committed = await askForActivity(seat);
    await drive(seat, { kind: "regenerate" }, anotherGrant);
    await expectChoices(seat, "agreed", "start");
    const { id: messageId, takes } = await latestMessage(seat, "assistant");
    expect(messageId).toBe(committed.id);
    const previousTake = replyTakesSchema.parse(takes).takes.find((take) => take.content === grant);
    if (!previousTake) throw new Error("Expected the earlier grant to be available as a take");

    let switchResult: Response | undefined;
    const switchGrant = async () => {
      switchResult = await selectTake(
        apiRequest(`/api/chats/${seat.chatId}/messages/${messageId}/take`, {
          method: "PATCH", body: { takeId: previousTake.id },
        }),
        routeCtx({ chatId: seat.chatId, messageId }),
      );
    };
    if (when === "during regeneration") {
      replay.onStream = switchGrant;
      await drive(seat, { kind: "regenerate" }, anotherGrant);
      expect((await readChat(seat)).messages.find(m => m.id === messageId)?.content).toBe(grant);
    } else if (when === "during onset") {
      replay.onStream = switchGrant;
      await send(seat, "start");
      const receipt = parseChatMessageMeta((await latestMessage(seat, "assistant")).meta).intimate;
      expect(receipt?.sniff.phase).not.toBe("underway");
      expect(receipt?.scent).toBeUndefined();
    } else {
      await switchGrant();
    }
    if (!switchResult) throw new Error("Expected to switch the take");
    expect(await expectJson(switchResult, 200)).toMatchObject({ content: grant });
    await expectNoActivityAccess(seat);
    await expectNoStart(seat);
  });

  it("rejects an onset prepared from a stale revision even when the wording is unchanged", async () => {
    const seat = await activityChat();
    const { id } = await askForActivity(seat);
    replay.onStream = async () => {
      const row = await latestMessage(seat, "assistant");
      const meta = parseChatMessageMeta(row.meta);
      if (!meta.intimate) throw new Error("Expected a decision");
      meta.intimate.sniff.revision++;
      await db().update(characterChatMessages).set({ meta: { ...(row.meta as object), intimate: meta.intimate } })
        .where(eq(characterChatMessages.id, id));
    };
    await send(seat, "start");
    expect(parseChatMessageMeta((await latestMessage(seat, "assistant")).meta).intimate).toBeUndefined();
    await expectNoActivityAccess(seat);
  });

  it("does not transfer a grant to a different adult persona", async () => {
    const seat = await activityChat();
    await askForActivity(seat);
    const [other] = await db().insert(personas).values({
      ownerId: fixture.userId, name: "Morgan", title: "Other Morgan",
      profile: { age: "30", speciesId: "human", intimatePreference: { interest: "foot-fetish" } },
    }).returning({ id: personas.id });
    if (!other) throw new Error("Expected a second adult persona");
    const changed = await changePlayer(apiRequest(`/api/chats/${seat.chatId}/player-state`, {
      method: "PATCH", body: { personaId: other.id },
    }), routeCtx({ chatId: seat.chatId }));
    expect(await expectJson(changed, 200)).toMatchObject({ personaId: other.id });
    await expectNoActivityAccess(seat);
    await expectNoStart(seat);
  });

  it("expires the answer window when a different beat intervenes", async () => {
    const seat = await activityChat();
    await offeredActivity(seat);
    await drive(seat, { kind: "send", content: "How about another film?" }, '“How about a comedy?”');
    await send(seat, "yes", '“All right.”');
    await expectNoActivityAccess(seat);
    await expectNoStart(seat);
  });

  it.each(["error", "content-filter", "length", "player-stop"])(
    "does not move a committed permission onto a %s retake with a valid-looking grant", async (failure) => {
      const seat = await activityChat();
      const committed = await askForActivity(seat);
      let didStop = false;
      if (failure === "player-stop") {
        replay.onStream = async () => {
          const response = await stopReply(
            apiRequest(`/api/chats/${seat.chatId}/stop`, { method: "POST" }), routeCtx({ chatId: seat.chatId }),
          );
          didStop = response.ok;
        };
      } else {
        replay.finishReason = failure;
      }

      await drive(seat, { kind: "regenerate" }, anotherGrant);
      if (failure === "player-stop") expect(didStop).toBe(true);
      const transcript = await readChat(seat);
      expect(transcript.messages.find(({ id }) => id === committed.id)?.content).toBe(anotherGrant);
      await expectNoActivityAccess(seat);
      await expectNoStart(seat);
    },
  );

  it("keeps the original committed take when a retake produces zero text", async () => {
    const seat = await activityChat();
    const committed = await askForActivity(seat);
    replay.finishReason = "stop";
    await drive(seat, { kind: "regenerate" }, "");
    const transcript = await expectChoices(seat, "agreed", "start");
    expect(transcript.messages.find(({ id }) => id === committed.id)?.content).toBe(grant);
    expect(await savedActivity(seat)).toEqual(committed);
  });

  it("keeps a stop binding even when it came while browsing a different take", async () => {
    const seat = await activityChat();
    await askForActivity(seat);
    await drive(seat, { kind: "regenerate" }, anotherGrant);
    const previous = await latestMessage(seat, "assistant");
    const ring = replyTakesSchema.parse(previous.takes);
    const old = ring.takes.find(t => t.content === grant);
    if (!old) throw new Error("Expected the first grant");
    const display = async (takeId: string) => {
      const messageId = previous.id;
      const result = await selectTake(apiRequest(`/api/chats/${seat.chatId}/messages/${messageId}/take`, {
        method: "PATCH", body: { takeId },
      }), routeCtx({ chatId: seat.chatId, messageId }));
      expect(result.status).toBe(200);
    };
    await display(old.id);
    await send(seat, "stop", "");
    const { id: messageId } = await latestMessage(seat, "user");
    const deleted = await removeMessage(
      apiRequest(`/api/chats/${seat.chatId}/messages/${messageId}`, { method: "DELETE" }),
      routeCtx({ chatId: seat.chatId, messageId }),
    );
    expect(deleted.status).toBe(200);
    await display(ring.activeId);
    await expectNoActivityAccess(seat);
    await expectNoStart(seat);
  });

  it("does not revive a withdrawn agreement after a stop turn yields no reply", async () => {
    const seat = await activityChat();
    await askForActivity(seat);
    await send(seat, "start");
    await expectChoices(seat, "underway", "stop");
    replay.finishReason = "error";
    await send(seat, "stop", "");
    const { id: messageId } = await latestMessage(seat, "user");
    const deleted = await removeMessage(
      apiRequest(`/api/chats/${seat.chatId}/messages/${messageId}`, { method: "DELETE" }),
      routeCtx({ chatId: seat.chatId, messageId }),
    );
    expect(deleted.status).toBe(200);
    await expectNoActivityAccess(seat);
    await expectNoStart(seat);
  });
});
