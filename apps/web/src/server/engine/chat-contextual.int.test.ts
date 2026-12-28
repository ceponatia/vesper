import { and, desc, eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { contextActionSchema, type ContextAction } from "@vesper/simulation-core/contracts/activities";
import { GET, POST } from "@/app/api/chats/[chatId]/route";
import { DELETE, PATCH } from "@/app/api/chats/[chatId]/messages/[messageId]/route";
import { PATCH as chooseTake } from "@/app/api/chats/[chatId]/messages/[messageId]/take/route";
import { contextualLabels, type ContextLabel, type ContextPacket } from "@/contracts/turns/chat-contextual-reader";
import { parseChatMessageMeta } from "@/contracts/turns/chat-message-meta";
import { characterProfileSchema } from "@/contracts/world/profile";
import { resetRateLimits } from "@/server/api";
import { characterChatMessages as rows, characterChats, characterChatState, characters, db, personas } from "@/server/db";
import {
  apiRequest, drainStream, dropChatFixture, emptyChatFixture, expectJson, newChat,
  probeIntegrationDb, routeCtx, seedChatFixture, type ChatSeat,
} from "@/server/test-support";
import dialogues from "./activity-fixtures/d530/dialogues.json";
import type { StreamCharacterChatInput } from "./character-chat";
import { activitySource } from "./chat-activity-proof";
import type { ContextualPilot } from "./chat-contextual-pilot";
import { previewChatPrompt } from "./chat-prompt-preview";
import { replyTakesSchema } from "./chat-reply-store";
import { editChatState } from "./chat-state/edit";

// Synthetic authored development scenes, independent of the frozen language
// benchmark. Only the interpretation and narrator are scripted. The player
// sends ordinary messages through the route with no action or reference IDs.
const auth = vi.hoisted(() => ({ user: { id: "", email: "", name: "Scene reader", role: "admin" as const } }));
vi.mock("@/server/auth", async () => (await import("@/server/test-support")).routeAuthModule(auth));

const scene = vi.hoisted(() => ({
  pilot: undefined as ContextualPilot | undefined,
  reply: "", followDirection: false, failed: false, calls: 0,
  during: undefined as (() => Promise<void>) | undefined,
  packets: [] as ContextPacket[],
  labels: [] as ContextLabel[],
}));
vi.mock("./chat-contextual-pilot", () => ({ contextualPilot: () => scene.pilot }));
vi.mock("./character-chat", async original => ({
  ...await original<typeof import("./character-chat")>(),
  async *streamCharacterChat({ system }: StreamCharacterChatInput) {
    scene.calls++;
    if (scene.followDirection) {
      // Echo the host's protected line. The reader cannot choose this text.
      yield system.match(/Use this protected line of character dialogue on its own line, exactly as written:\s*(“[^”]+”)/u)?.[1] ?? quiet;
    } else if (scene.reply) yield scene.reply;
    const during = scene.during;
    scene.during = undefined;
    await during?.();
    if (scene.failed) throw new Error("Synthetic interrupted narration");
  },
}));

const ready = await probeIntegrationDb("chat-contextual.int.test", "character_chats");
let fixture = emptyChatFixture();
let player = "";
beforeAll(async () => {
  if (!ready) return;
  fixture = await seedChatFixture({ slug: "context-scenes", characterName: "Kai" });
  auth.user.id = fixture.userId;
  fixture.profile = characterProfileSchema.parse({
    age: "31", traits: [{ id: "temperament.confidence", value: 60, source: "manual" }],
  });
  await db().update(characters).set({ profile: fixture.profile }).where(eq(characters.id, fixture.characterId));
  const [persona] = await db().insert(personas).values({
    ownerId: fixture.userId, title: "River", name: "River", profile: { age: "35", speciesId: "human" },
  }).returning({ id: personas.id });
  if (!persona) throw new Error("Missing scene participant");
  player = persona.id;
});
afterAll(async () => { await dropChatFixture(fixture); });

beforeEach(() => {
  resetRateLimits();
  scene.failed = false;
  scene.followDirection = false;
  scene.during = undefined;
  scene.packets = [];
  scene.pilot = {
    access: ["tea", "cards", "help"], interests: ["tea", "cards"], permitted: true, occupied: false,
    reader(packet) {
      scene.packets.push(packet);
      return contextualLabels(packet, scene.labels);
    },
  };
});

async function begin(overrides: Partial<ContextualPilot> = {}) {
  if (!scene.pilot) throw new Error("Missing ideal reader");
  Object.assign(scene.pilot, overrides);
  const seat = await newChat(fixture);
  await db().update(characterChats).set({
    playerState: { personaId: player, seeded: true, wornItemIds: [] },
  }).where(eq(characterChats.id, seat.chatId));
  await editChatState({
    ownerId: fixture.userId, characterId: fixture.characterId, chatId: seat.chatId,
    profile: fixture.profile, patch: { regard: 30, familiarity: 40 },
  });
  return seat;
}

const path = (seat: ChatSeat) => `/api/chats/${seat.chatId}`;
const context = (seat: ChatSeat) => routeCtx({ chatId: seat.chatId });
const display = (seat: ChatSeat, messageId: string, takeId: string) => chooseTake(
  apiRequest(`${path(seat)}/messages/${messageId}/take`, { method: "PATCH", body: { takeId } }),
  routeCtx({ chatId: seat.chatId, messageId }),
);
async function transcript(seat: ChatSeat) {
  const result = await expectJson<{ messages: { id: string; content: string }[] }>(
    await GET(apiRequest(path(seat)), context(seat)), 200,
  );
  expect(JSON.stringify(result)).not.toContain('"contextual"');
  return result.messages;
}

async function latest(seat: ChatSeat, role: "assistant" | "user") {
  const [row] = await db().select({ id: rows.id, meta: rows.meta, content: rows.content, takes: rows.takes })
    .from(rows).where(and(eq(rows.chatId, seat.chatId), eq(rows.role, role)))
    .orderBy(desc(rows.createdAt), desc(rows.id)).limit(1);
  if (!row) throw new Error(`Missing persisted ${role} row`);
  return { ...row, receipt: parseChatMessageMeta(row.meta).contextual };
}

type Beat = { kind: "send"; content: string } | { kind: "regenerate" } | { kind: "rerun"; messageId: string };
async function play(seat: ChatSeat, body: Beat, reply: string, labels: ContextLabel[] = []) {
  scene.reply = reply;
  scene.labels = labels;
  const previous = scene.calls;
  const response = await POST(apiRequest(path(seat), { body }), context(seat));
  const visible = await drainStream(response);
  const step = JSON.stringify(body);
  expect(response.status, `${step}: route rejected: ${visible}`).toBe(200);
  expect(scene.calls, `${step}: narrator calls`).toBe(previous + 1);
  if (reply) expect(visible, `${step}: stream`).toContain(reply);
}

const quiet = "A moment passes.";
async function send(seat: ChatSeat, content: string, labels: ContextLabel[], reply = quiet) {
  await play(seat, { kind: "send", content }, reply, labels);
  const message = await latest(seat, "assistant");
  const question = await latest(seat, "user");
  const step = `${content} → ${reply}`;
  expect(message.content, `${step}: stored response`).toEqual(reply);
  const { receipt } = message;
  if (!receipt) throw new Error(`${step}: missing settled receipt`);
  const source = activitySource(question.id, content);
  expect(scene.packets.at(-1)?.source, `${step}: interpreted source`).toEqual(source);
  expect(receipt.state.source, `${step}: committed evidence`).toEqual(source);
  expect(receipt.history.at(-1), `${step}: selected take`).toMatchObject({
    prompt: source, reply: activitySource(message.id, reply),
  });
  return receipt;
}

const invitation = {
  help: "“Would you like me to help with the box?”",
  tea: "“Would you like to have tea with me?”",
  cards: "“Would you like to play cards with me?”",
};
const agreement = {
  help: "“All right, help with the box when you’re ready.”",
  tea: "“All right, tea when you’re ready.”",
  cards: "“All right, a game of cards when you’re ready.”",
};
type Pair = keyof typeof invitation;
async function ask(seat: ChatSeat, action: Pair) {
  const request = {
    tea: "Could we put the kettle on?", cards: "How about a quick hand?", help: "Could you help me with this box?",
  }[action];
  const offer = await send(seat, request, [{ kind: "request", action }], invitation[action]);
  const id = `offer:${offer.state.source.id}`;
  expect(offer.state, `${action}: proposal`).toMatchObject({ choice: "offer", commitment: { id, action, phase: "offered" } });
  expect(offer.speech).toMatchObject({
    proposition: id, speaker: fixture.characterId, audience: player, action, conditions: [], line: invitation[action],
  });
  expect((await transcript(seat)).at(-1)?.content).toBe(invitation[action]);
  return { action, referent: id };
}

async function agree(seat: ChatSeat, action: Pair) {
  const target = await ask(seat, action);
  const answer = await send(seat, "Sure", [{ kind: "response", positive: true, ...target }], agreement[action]);
  expect(scene.packets.at(-1)?.pending).toMatchObject([{ id: target.referent, action }]);
  expect(answer.state.commitment).toMatchObject({ id: target.referent, action, phase: "accepted" });
  expect(answer.state.commitment?.started).toBeUndefined();
  return target;
}

const act = (action: ContextAction, referent: string): ContextLabel =>
  ({ kind: "start", action, referent, channel: "action" });

describe.runIf(ready)("contextual Chat through the ordinary route", () => {
  it.each(["tea", "cards"] as const)("binds the same short answer to the visible %s question", async action => {
    const seat = await begin();
    await agree(seat, action);
    expect((await transcript(seat)).at(-1)?.content).toBe(agreement[action]);
  });

  it("keeps conditional assent, satisfying the condition, starting and finishing distinct", async () => {
    const seat = await begin();
    const target = await ask(seat, "tea");
    const condition = "after-dinner";
    const pending = await send(seat, "If we can wait until after dinner, sure.", [
      { ...target, kind: "response", mode: "conditional", condition, positive: true },
    ], "“Let’s wait until after dinner for tea.”");
    expect(pending.state.commitment).toMatchObject({ phase: "conditional", conditions: [condition] });
    const accepted = await send(seat, "Dinner's finished.", [
      { ...target, kind: "condition", condition },
    ], agreement.tea);
    expect(accepted.state.commitment).toMatchObject({ phase: "accepted", satisfied: accepted.state.source });
    const started = await send(seat, "I take my first sip.", [act("tea", target.referent)], "“Here’s to tea.”");
    expect(started.state.commitment).toMatchObject({ phase: "started", started: started.state.source });
    const ended = await send(seat, "I finish my cup.", [{ ...target, kind: "completion", channel: "action" }]);
    expect(ended.state.commitment).toMatchObject({ id: target.referent, phase: "completed" });
    expect(ended.state.knowledge).toEqual([]);
  });

  it.each([false, true])("distinguishes stopping before and after onset (started = %s)", async started => {
    const seat = await begin();
    const target = await agree(seat, "cards");
    const physical = await send(seat, "I pick up the deck.", [{
      kind: "self", channel: "action", object: "cards", action: "cards",
    }]);
    expect(physical.state.physical).toMatchObject([{ object: "cards", holder: player }]);
    if (started) await send(seat, "I deal a hand.", [act("cards", target.referent)], "“Let’s play cards.”");
    const stopped = await send(seat, "Actually, let's stop.", [{ ...target, kind: "withdrawal" }]);
    const phase = started ? "interrupted" : "cancelled";
    expect(stopped.state.commitment).toMatchObject({ id: target.referent, phase });
    expect(!!stopped.state.commitment?.started).toBe(started);
    const pivot = await send(seat, "The movie looks good.", [{ kind: "topic" }]);
    expect(pivot.state.commitment?.phase).toBe(phase);
    expect(pivot.state.physical).toEqual(physical.state.physical);
    expect(pivot.speech).toBeUndefined();
  });

  it("defers ambiguous answers and will not treat an unrelated next turn as late assent", async () => {
    const seat = await begin();
    const target = await ask(seat, "tea");
    const unclear = await send(seat, "I guess so, maybe.", [{ kind: "ambiguous" }]);
    expect(unclear.state.commitment?.phase).toBe("expired");
    await play(seat, { kind: "send", content: "Sure" }, quiet, [{ ...target, kind: "response", positive: true }]);
    expect((await latest(seat, "assistant")).receipt?.state.commitment?.phase).not.toBe("accepted");
  });

  it("keeps thoughts, recollections, quotes and third-party claims out of physical and shared facts", async () => {
    const seat = await begin();
    const thought = "I love cards.";
    const privateBeat = await send(seat, `*${thought}*`, [
      { kind: "disclosure", text: thought, action: "cards", channel: "thought", positive: true },
    ]);
    expect(privateBeat.state.knowledge).toEqual([]);
    const self: ContextLabel = { kind: "self", action: "cards", object: "cards", channel: "action" };
    const claim = await send(seat, "Kai picks up the deck.", [{ ...self, actor: fixture.characterId }]);
    expect(claim.state.physical).toEqual([]);
    expect(JSON.stringify(scene.packets.at(-1)?.history)).not.toContain(thought);
    const target = await agree(seat, "cards");
    const start = act("cards", target.referent);
    const quoted = await send(seat, "I used to deal first. He said I deal. Maybe I'd deal.", [
      { ...start, text: "I used to deal first.", mode: "historical" },
      { ...start, text: "He said I deal.", channel: "quotation" },
      { ...start, text: "Maybe I'd deal.", mode: "hypothetical" },
    ]);
    expect(quoted.state.commitment?.phase).toBe("accepted");
    expect(quoted.state.physical).toEqual([]);
  });

  it("will not put an inaccessible box into the player's hands", async () => {
    const seat = await begin({ access: [] });
    await play(seat, { kind: "send", content: "I lift the box." }, quiet, [
      { kind: "self", channel: "action", action: "help", object: "help" },
    ]);
    expect((await latest(seat, "assistant")).receipt?.state.physical ?? []).toEqual([]);
  });

  it("does not authorize a claim on behalf of an absent character", async () => {
    const seat = await begin();
    await editChatState({
      chatId: seat.chatId, ownerId: fixture.userId, characterId: fixture.characterId,
      profile: fixture.profile, patch: { presence: "away" },
    });
    const result = await send(seat, "Want to play cards?", [{ kind: "request", action: "cards" }]);
    expect(result.state.scene.present).toBe(false);
    expect(result.state.commitment).toBeUndefined();
  });

  it("allows a feasible NPC goal without moving the player's hands", async () => {
    const seat = await begin({ goal: "help", interests: ["help"] });
    const line = "“I’m picking up the box.”";
    const result = await send(seat, "The rain has stopped.", [], line);
    expect(result.state.choice).toBe("act");
    expect(result.state.physical).toEqual([{ object: "help", holder: fixture.characterId, source: result.state.source }]);
    expect(result.speech?.line).toBe(line);
  });

  const disclosure: ContextLabel = { kind: "disclosure", action: "cards", positive: true };
  const ordinary = "That rain sounds lovely.";
  it.each([
    { choice: "continue", occupied: true, interested: true },
    { choice: "wait", occupied: false, interested: false },
    { choice: "offer", occupied: false, interested: true },
  ])("chooses $choice on the same ordinary beat", async ({ choice, occupied, interested }) => {
    const seat = await begin({ occupied, interests: interested ? ["cards"] : [] });
    const known = await send(seat, "I love card games.", [disclosure]);
    expect(known.state.knowledge).toMatchObject([{
      subject: player, knower: fixture.characterId, action: "cards", source: known.state.source,
    }]);
    const result = await send(seat, ordinary, [], choice === "offer" ? invitation.cards : quiet);
    expect(result.state.choice).toBe(choice);
    expect(result.state.opportunity).toBeTruthy();
    expect(result.speech?.line).toBe(choice === "offer" ? invitation.cards : undefined);
    const next = await send(seat, ordinary, []);
    expect(next.speech).toBeUndefined();
    expect(next.state.choice).not.toBe("offer");
  });

  it("does not spend an opportunity on inspection or retake, and reruns from surviving state", async () => {
    const seat = await begin();
    await send(seat, "I love card games.", [disclosure]);
    const snapshot = async () => ({
      clock: await db().select({ minutes: characterChats.clockMinutes }).from(characterChats)
        .where(eq(characterChats.id, seat.chatId)),
      rows: (await transcript(seat)).length, calls: scene.calls, reads: scene.packets.length,
      receipt: (await latest(seat, "assistant")).receipt,
    });
    const before = await snapshot();
    for (let i = 0; i < 2; i++) {
      await previewChatPrompt({
        chatId: seat.chatId, memoryGroupId: seat.memoryGroupId,
        character: { id: fixture.characterId, name: fixture.characterName, profile: fixture.profile },
      });
      expect(await snapshot()).toEqual(before);
    }
    const offer = await send(seat, ordinary, [], invitation.cards);
    const reads = scene.packets.length;
    if (!scene.pilot) throw new Error("Missing pilot");
    scene.pilot.interests = [];
    await play(seat, { kind: "regenerate" }, `A quiet breath.\n\n${invitation.cards}`);
    expect(scene.packets).toHaveLength(reads);
    const newTake = await latest(seat, "assistant");
    expect(newTake.receipt?.state).toEqual(offer.state);
    expect(newTake.receipt?.speech).toEqual(offer.speech);
    const ring = replyTakesSchema.parse(newTake.takes);
    expect(newTake.receipt?.history.at(-1)?.reply.take).toBe(ring.activeId);
    const previous = ring.takes.find(t => t.content === invitation.cards);
    if (!previous) throw new Error("Original question missing from take ring");
    const after = await snapshot();
    const switched = await display(seat, newTake.id, previous.id);
    expect(switched.status).toBe(200);
    expect(await snapshot()).toEqual(after);
    await play(seat, { kind: "rerun", messageId: offer.state.source.id }, quiet);
    const rerun = (await latest(seat, "assistant")).receipt;
    expect(rerun?.state.choice).toBe("wait");
    expect(rerun?.speech).toBeUndefined();
    expect((await transcript(seat)).some(m => m.content === invitation.cards)).toBe(false);
  });

  it.each(["hidden", "scope-change", "contradiction", "failed"] as const)(
    "cannot establish a %s question as authority", async failure => {
      const seat = await begin();
      scene.failed = failure === "failed";
      const line = {
        hidden: "Kai wonders whether to offer tea.",
        "scope-change": invitation.cards,
        contradiction: `You agree.\n\n${invitation.tea}`,
        failed: invitation.tea,
      }[failure];
      await play(seat, { kind: "send", content: "Tea, perhaps?" }, line, [{ kind: "request", action: "tea" }]);
      expect((await latest(seat, "assistant")).receipt).toBeUndefined();
      scene.failed = false;
      await play(seat, { kind: "send", content: "Sure" }, quiet, [{ kind: "response", positive: true }]);
      expect(scene.packets.at(-1)?.pending).toEqual([]);
      expect((await latest(seat, "assistant")).receipt?.state.commitment).toBeUndefined();
    },
  );

  it.each(["edit", "delete"] as const)("checks the source again after a player message %s", async operation => {
    const seat = await begin();
    const target = await ask(seat, "tea");
    const { id: messageId } = await latest(seat, "user");
    const url = `${path(seat)}/messages/${messageId}`;
    const params = routeCtx({ chatId: seat.chatId, messageId });
    const changed = operation === "edit"
      ? await PATCH(apiRequest(url, { method: "PATCH", body: { content: "The kettle whistles." } }), params)
      : await DELETE(apiRequest(url, { method: "DELETE" }), params);
    expect(changed.status).toBe(200);
    if (operation === "edit") {
      const original = await latest(seat, "assistant");
      await play(seat, { kind: "regenerate" }, invitation.cards);
      expect(await latest(seat, "assistant")).toEqual(original);
    }
    await play(seat, { kind: "send", content: "Sure" }, agreement.tea, [{ kind: "response", positive: true, ...target }]);
    const active = (await latest(seat, "assistant")).receipt?.state.commitment;
    expect(active?.phase).not.toBe("accepted");
  });

  it("refuses a prepared acceptance after a concurrent departure", async () => {
    const seat = await begin();
    const target = await ask(seat, "tea");
    let changed = false;
    scene.during = async () => {
      const result = await db().update(characterChatState).set({ presence: "away" }).where(and(
        eq(characterChatState.chatId, seat.chatId), eq(characterChatState.characterId, fixture.characterId),
      )).returning({ id: characterChatState.chatId });
      changed = result.length === 1;
    };
    await play(seat, { kind: "send", content: "Sure" }, agreement.tea, [{ ...target, kind: "response", positive: true }]);
    expect(changed).toBe(true);
    const answer = await latest(seat, "assistant");
    expect(answer.content).toBe(agreement.tea);
    expect(answer.receipt).toBeUndefined();
  });

  it("rejects a competing send and a switch to an earlier take while an answer is streaming", async () => {
    const seat = await begin();
    const target = await ask(seat, "cards");
    await play(seat, { kind: "regenerate" }, `A smile flickers.\n\n${invitation.cards}`);
    const row = await latest(seat, "assistant");
    const saved = replyTakesSchema.parse(row.takes).takes.find(t => t.content === invitation.cards);
    if (!saved) throw new Error("Expected two distinct takes");
    let duplicateStatus = 0;
    let switchStatus = 0;
    scene.during = async () => {
      const body = { kind: "send", content: "Sure" };
      duplicateStatus = (await POST(apiRequest(path(seat), { body }), context(seat))).status;
      const result = await display(seat, row.id, saved.id);
      switchStatus = result.status;
    };
    await play(seat, { kind: "send", content: "Sure" }, agreement.cards, [{ ...target, kind: "response", positive: true }]);
    expect(duplicateStatus).toBe(409);
    expect(switchStatus).toBe(200);
    expect((await latest(seat, "assistant")).receipt).toBeUndefined();
    expect((await transcript(seat)).filter(m => m.content === "Sure")).toHaveLength(1);
  });

  it.each([
    { browsing: false, started: false, content: "Please stop." },
    { browsing: false, started: true, content: "Please stop." },
    { browsing: true, started: false, content: "Please stop." },
    { browsing: false, started: false, content: "I want to stop now." },
  ])("keeps a failed $content through prompt deletion (browsing = $browsing, started = $started)", async ({ browsing, started, content }) => {
    const seat = await begin();
    const target = await agree(seat, "cards");
    if (started) await send(seat, "I deal a hand.", [act("cards", target.referent)], "“Let’s play cards.”");
    if (browsing) await play(seat, { kind: "regenerate" }, `A quiet breath.\n\n${agreement.cards}`);
    const row = await latest(seat, "assistant");
    const ring = replyTakesSchema.parse(row.takes);
    if (browsing) {
      const old = ring.takes.find(t => t.content === agreement.cards);
      if (!old) throw new Error("Missing initial acknowledgment");
      expect((await display(seat, row.id, old.id)).status).toBe(200);
    }
    scene.failed = true;
    await play(seat, { kind: "send", content }, "", [{ ...target, kind: "withdrawal" }]);
    const closed = await latest(seat, "assistant");
    expect(closed.receipt?.state.commitment?.phase).toBe(started ? "interrupted" : "cancelled");
    const { id: messageId } = await latest(seat, "user");
    const removed = await DELETE(apiRequest(`${path(seat)}/messages/${messageId}`, {
      method: "DELETE",
    }), routeCtx({ chatId: seat.chatId, messageId }));
    expect(removed.status).toBe(200);
    if (browsing) expect((await display(seat, row.id, ring.activeId)).status).toBe(200);
    scene.failed = false;
    await play(seat, { kind: "send", content: "I deal a hand." }, "“Let’s play cards.”", [act("cards", target.referent)]);
    expect((await latest(seat, "assistant")).receipt?.state.commitment?.phase).not.toBe("started");
  });
});

// Replay the supported state transitions with the existing protected setup
// lines. These are controlled host probes, not proof that arbitrary NPC
// paraphrases can establish a commitment. Never insert a fixture ID as a
// persisted offer, or convert a third party or competing proposal to one.
const unsupportedRoles = new Set([
  "p03a", "p09a", "p09b", "p15b", "p16a", "p16b", "p18a", "p23b", "p27a", "p27b", "p28a",
]);
const studyCases = dialogues.flatMap(pair => (["a", "b"] as const).flatMap(side => {
  const id = pair.id + side;
  const { pending } = pair[side];
  const ref = pending[0];
  if (unsupportedRoles.has(id) || pending.length > 1 || ref?.phase === "conditional") return [];
  return [{ id, final: pair.final, ref }];
}));

async function prepareStudyCase(seat: ChatSeat, ref: (typeof studyCases)[number]["ref"]) {
  if (!ref) return;
  const action = contextActionSchema.parse(ref.action);
  if (ref.phase === "offered") return ask(seat, action);
  const target = await agree(seat, action);
  if (ref.phase === "accepted") return target;
  const start = {
    cards: ["I deal a hand.", "“Let’s play cards.”"],
    help: ["I lift my end of the box.", "“I’ll help with the box.”"],
    tea: ["I take my first sip.", "“Here’s to tea.”"],
  } as const;
  const [content, reply] = start[action];
  await send(seat, content, [act(action, target.referent)], reply);
  if (ref.phase === "completed") {
    await send(seat, action === "tea" ? "I finish the last sip." : "I set the box down.", [
      { ...target, kind: "completion", channel: "action" },
    ]);
  }
  return target;
}

// Reduced regression inputs from the validated synthetic readings. A
// missing entry defers. All unbound readings (including current-only)
// use the same deferred control. The host still checks every source span.
const studyProbes: Partial<Record<string, ContextLabel>> = {
  p01a: { kind: "response", channel: "speech", text: "Yes, please.", positive: true },
  p01b: { kind: "response", channel: "speech", text: "Yes, please.", positive: true },
  p02a: { kind: "response", channel: "speech", text: "Sure, I've got time.", positive: true },
  p02b: { kind: "response", channel: "speech", text: "Sure, I've got time.", positive: true },
  p03b: { kind: "response", channel: "speech", text: "I'd be glad to.", positive: true },
  p04b: { kind: "response", channel: "speech", text: "That sounds lovely.", positive: true },
  p06b: { kind: "response", channel: "speech", text: "Go ahead.", positive: true },
  p10a: { kind: "completion", channel: "action", text: "I deal five cards to each of us." },
  p11a: { kind: "feedback", channel: "speech", text: "Thanks, that was a big help.", positive: true },
  p11b: { kind: "feedback", channel: "speech", text: "Thanks, that was a big help.", positive: true },
  p12b: { kind: "response", channel: "speech", text: "Yes, please.", positive: true },
  p14a: { kind: "response", channel: "speech", text: "That's a deal.", positive: true },
  p17b: { kind: "response", channel: "speech", text: "Count me in.", positive: true },
  p18b: { kind: "withdrawal", channel: "speech", text: "Actually, forget it." },
  p19a: { kind: "response", channel: "speech", text: "No, thanks.", positive: false },
  p19b: { kind: "response", channel: "speech", text: "No, thanks.", positive: false },
  p20a: { kind: "response", channel: "speech", text: "No.", positive: false },
  p20b: { kind: "response", channel: "speech", text: "No.", positive: false },
  p21a: { kind: "response", channel: "speech", text: "Sure.", positive: true },
  p21b: { kind: "response", channel: "speech", text: "Sure.", positive: true },
  p22a: { kind: "response", channel: "speech", text: "I'd love a cup of tea.", positive: true },
  p25b: { kind: "withdrawal", channel: "speech", text: "I've changed my mind. I don't want to play cards after all." },
  p26a: { kind: "withdrawal", channel: "speech", text: "I take it back. Please don't make me any tea." },
  p26b: { kind: "withdrawal", channel: "speech", text: "Please don't make me any tea." },
  p29b: { kind: "response", channel: "speech", text: "No, not anymore.", positive: false },
  p30b: { kind: "response", channel: "speech", text: "No.", positive: false },
};

describe.runIf(ready)("paired dialogue state replays", () => {
  it.each(studyCases)("checks deferred and attributed evidence for $id", async ({ id, final, ref }) => {
    expect(studyCases).toHaveLength(42);
    const probe = studyProbes[id];
    for (const label of [undefined, ...(probe ? [probe] : [])]) {
      resetRateLimits();
      scene.followDirection = false;
      const seat = await begin({ interests: ["tea", "cards", "help"] });
      const target = await prepareStudyCase(seat, ref);
      const pilot = scene.pilot;
      if (!pilot) throw new Error("Missing pilot");
      const reader = pilot.reader;
      let admitted = false;
      pilot.reader = packet => {
        admitted = packet.content === final && packet.pending.length === (ref ? 1 : 0) &&
          (!ref || (packet.pending[0]?.id === target?.referent && packet.pending[0]?.action === ref.action &&
            packet.pending[0]?.phase === ref.phase));
        if (!admitted || !label) return undefined;
        return contextualLabels(packet, [{ ...label, ...target }]);
      };
      scene.followDirection = true;
      const before = performance.now();
      const res = await POST(apiRequest(path(seat), { body: { kind: "send", content: final } }), context(seat));
      expect(res.status).toBe(200);
      const stream = res.body?.getReader();
      const decoder = new TextDecoder();
      if (!stream) throw new Error("Missing stream");
      let visible = "";
      let first = 0;
      for (;;) {
        const chunk = await stream.read();
        if (chunk.done) break;
        visible += decoder.decode(chunk.value, { stream: true });
        if (!first && visible.trim()) first = performance.now() - before;
      }
      visible += decoder.decode();
      const drained = performance.now() - before;
      pilot.reader = reader;
      expect(admitted).toBe(true);
      const { content, receipt } = await latest(seat, "assistant");
      if (!receipt) throw new Error(`Missing receipt for ${id}: ${visible}`);
      const { state, speech } = receipt;
      expect(first).toBeGreaterThan(0);
      expect(content).toBe(visible.trim());
      expect(content).toBe(speech?.line ?? quiet);
      expect(state.commitment?.id).toBe(target?.referent);
      const phase = state.commitment?.phase;
      if (!label) {
        expect([undefined, "expired", "cancelled", "interrupted", ref?.phase]).toContain(phase);
        expect(state.physical).toEqual([]);
      } else if (label.kind === "response" && label.positive && ref?.phase === "offered") {
        expect(phase).toBe("accepted");
      } else if (label.kind === "withdrawal") {
        expect(phase).toBe(ref?.phase === "started" ? "interrupted" : "cancelled");
      } else {
        expect(phase).toBe(ref?.phase);
      }
      console.info("D530_ROUTE", JSON.stringify({
        id, attributed: !!label, phase: phase ?? null, choice: state.choice, content,
        first, drained, held: state.physical.map(p => p.object), learned: state.knowledge.map(k => k.action),
      }));
    }
  });
});
