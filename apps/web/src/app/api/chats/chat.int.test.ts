import { and, desc, eq, inArray, sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { narratorRunProvenanceSchema, type NarratorRunProvenance } from "@/contracts/narrator-prompts";
import { newId } from "@/lib/ids";
import {
  characterChatMessages,
  characterChats,
  characterChatState,
  characters,
  chatParticipants,
  chatVisualCues,
  db,
  episodes,
  facts,
  images,
} from "@/server/db";

// Conversation-route integration suite: the /api/chats create handler plus the
// /api/chats/[chatId] GET/POST/DELETE and per-message PATCH/DELETE handlers
// invoked directly with mocked auth against
// DATABASE_URL. AI_FAKE forces demo mode, so the streamed reply is the
// deterministic placeholder — no provider key or network. Self-skips when the
// database is unreachable.

const authState = vi.hoisted(() => ({
  user: { id: "", email: "", name: "Chat Int", role: "admin" as const },
}));

vi.mock("@/server/auth", async () => (await import("@/server/test-support")).routeAuthModule(authState));

// The real persona ladder everywhere (it is a plain DB read), wrapped in a spy so
// ONE case can make the lookup fail and prove the message routes resolve it before
// they write. Every other call falls straight through to the original.
vi.mock("@/server/players", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/server/players")>();
  return { ...actual, resolveChatPersona: vi.fn(actual.resolveChatPersona) };
});

import { deleteChat, loadChatState, retrieveChatMemory, tryKeyedLock } from "@/server/engine";
import { resetRateLimits } from "@/server/api";
import { createNarratorPromptTemplate, setChatNarratorPromptSelection } from "@/server/narrator-prompts";
import { resolveChatPersona } from "@/server/players";
import { log } from "@/server/log";
import {
  apiRequest,
  bindAuthUser,
  canonicalImageRow,
  drainStream,
  endTestPool,
  expectApiError,
  expectJson,
  probeIntegrationDb,
  purgeOwnerRows,
  routeCtx,
  seedTestUser,
} from "@/server/test-support";
import { GET as chatsGet } from "./route";
import { POST as timeSkip } from "./[chatId]/time-skip/route";
import { DELETE as characterDelete } from "../characters/[id]/route";
import { DELETE as chatDelete, GET as chatGet, POST as chatSend } from "./[chatId]/route";
import { DELETE as msgDelete, PATCH as msgPatch } from "./[chatId]/messages/[messageId]/route";
import { GET as stateGet, PATCH as statePatch } from "./[chatId]/state/route";

import { ctx, msgCtx, postReq, getReq, delReq, patchMsgReq, delMsgReq, stateReq, createChat, insertMessage, rows } from "./test-support/route-fixtures";
import { registerChatTranscriptCases } from "./test-support/transcript-cases";
import { registerChatReplyTakeCases, registerChatReplyRerunCases } from "./test-support/reply-cases";
import { registerChatCastCases } from "./test-support/cast-cases";

// Self-skips when the database is unreachable; with required database probes
// (`REQUIRE_INTEGRATION_DB=true`) the same failure is fatal instead — this suite owns
// the chat/message deletion authorization cases, so a silent skip would hide
// them behind a green gate.
// Register case groups here so they still share this file's mocks and owner/DB lifecycle.
const ready = await probeIntegrationDb("chat.int.test", "character_chats");

// The whole suite drives one user through one process, so the in-memory per-user
// chat cap (the `chat` policy, 30/min) and the shared pre-auth per-IP window are
// both shared across every test — reset them per test so adding an exchange to
// one test can't 429 an unrelated one.
beforeEach(() => resetRateLimits());

/** Retry a probe until it returns non-null (fire-and-forget follow-ups), or null after ~3s. */
async function pollUntil<T>(probe: () => Promise<T | null>): Promise<T | null> {
  for (let attempt = 0; attempt < 60; attempt++) {
    const value = await probe();
    if (value !== null) return value;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  return null;
}

const ids = { character: "", chat: "", otherUser: "", otherCharacter: "", otherChat: "" };
/** Memory groups this suite planted facts/episodes into directly (cleaned in afterAll). */
const plantedGroups: string[] = [];

beforeAll(async () => {
  if (!ready) return;
  const user = await seedTestUser("chat-int", { name: "Chat Int", role: "admin" });
  const other = await seedTestUser("chat-int-other", { name: "Other" });
  bindAuthUser(authState, user);
  ids.otherUser = other.id;

  const [character] = await db().insert(characters).values({ ownerId: user.id, name: "Mara", profile: {} }).returning();
  const [otherCharacter] = await db().insert(characters).values({ ownerId: other.id, name: "NotYours", profile: {} }).returning();
  if (!character || !otherCharacter) throw new Error("failed to seed characters");
  ids.character = character.id;
  ids.otherCharacter = otherCharacter.id;

  ids.chat = (await createChat(ids.character)).id;
  // The other user's conversation is seeded directly — the mocked auth is pinned
  // to the main user, so the create handler can't act as them.
  const [otherChat] = await db().insert(characterChats).values({ ownerId: other.id }).returning({ id: characterChats.id });
  if (!otherChat) throw new Error("failed to seed foreign chat");
  await db().insert(chatParticipants).values({ chatId: otherChat.id, characterId: otherCharacter.id, memoryGroupId: newId() });
  ids.otherChat = otherChat.id;
});

afterAll(async () => {
  if (!ready) return;
  // Facts/episodes have no FK to chats (purge is app-level in deleteChat), so
  // directly-planted rows need explicit cleanup.
  if (plantedGroups.length) {
    await db().delete(facts).where(inArray(facts.chatMemoryGroupId, plantedGroups));
    await db().delete(episodes).where(inArray(episodes.chatMemoryGroupId, plantedGroups));
  }
  // images.owner_id has no ON DELETE cascade, chats own the transcript/state/summary
  // cascades, and users FK them (no cascade) — `purgeOwnerRows` owns that whole order.
  await purgeOwnerRows([authState.user.id, ids.otherUser]);
  await endTestPool();
});

async function messageCount(chatId: string): Promise<number> {
  const [row] = await db()
    .select({ n: sql<number>`count(*)::int` })
    .from(characterChatMessages)
    .where(eq(characterChatMessages.chatId, chatId));
  return row?.n ?? 0;
}

async function factCount(groupId: string): Promise<number> {
  const [row] = await db()
    .select({ n: sql<number>`count(*)::int` })
    .from(facts)
    .where(eq(facts.chatMemoryGroupId, groupId));
  return row?.n ?? 0;
}

async function cueCount(groupId: string): Promise<number> {
  const [row] = await db()
    .select({ n: sql<number>`count(*)::int` })
    .from(chatVisualCues)
    .where(eq(chatVisualCues.memoryGroupId, groupId));
  return row?.n ?? 0;
}

/** Plant the fact + episode the archivist would have extracted (demo mode skips it). */
async function plantMemory(groupId: string, messageId: string): Promise<void> {
  plantedGroups.push(groupId);
  await db().insert(facts).values({
    chatMemoryGroupId: groupId,
    kind: "knowledge",
    subjectName: "mara",
    text: "planted fact from the old take",
    sourceMessageId: messageId,
  });
  await db().insert(episodes).values({
    chatMemoryGroupId: groupId,
    turnNumber: 1,
    summary: "planted episode from the old take",
    sourceMessageId: messageId,
  });
}

describe.runIf(ready)("POST /api/chats/:chatId — send", () => {
  it("streams a demo reply and persists both the user line and the speaker-tagged reply", async () => {
    const res = await chatSend(postReq(ids.chat, { content: "Hello there" }), ctx(ids.chat));
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("text/plain");

    const text = await drainStream(res);
    expect(text).toContain("[Mara]");
    expect(text).toContain("Demo mode");

    // The stream settles only after the reply is persisted, so it's queryable now.
    const persisted = await rows(ids.chat);
    expect(persisted.map((m) => m.role)).toEqual(["user", "assistant"]);
    expect(persisted[0]?.content).toBe("Hello there");
    expect(persisted[1]?.content).toContain("[Mara]");
    expect(persisted[1]?.speakerCharacterId).toBe(ids.character); // the participant spoke it
  });

  it("preserves historic automatic plans without activating them on send, clock skip or reopen", async () => {
    const chat = await createChat(ids.character);
    const historicalPlans = [{
      id: "retired-plan", what: "historical chess promise", participants: ["Mara", "Chat Int"],
      when: { kind: "scheduled", targetMinutes: 2, label: "now" }, status: "upcoming", struckAtMinutes: 0,
    }];
    expect((await statePatch(stateReq(chat.id, { regard: 12 }), ctx(chat.id))).status).toBe(200);
    const historicMilestone = { at: new Date().toISOString(), kind: "plan_missed", label: "Historical chess promise missed" };
    await db().update(characterChats).set({ plans: historicalPlans, milestonesSeenAt: new Date(0) }).where(eq(characterChats.id, chat.id));
    await db().update(characterChatState).set({ milestones: [historicMilestone], openLoops: ["Historical chess promise"] })
      .where(and(eq(characterChatState.chatId, chat.id), eq(characterChatState.characterId, ids.character)));
    plantedGroups.push(chat.memoryGroupId);
    // Even an anomalously pinned automatic commitment must not reach live recall.
    await db().insert(facts).values([
      { chatMemoryGroupId: chat.memoryGroupId, kind: "commitment", subjectName: "Mara", text: "Historical chess promise", pinned: true, origin: "extracted" },
      { chatMemoryGroupId: chat.memoryGroupId, kind: "knowledge", subjectName: "Mara", text: "Mara keeps a blue mug", pinned: true, origin: "player" },
    ]);
    const recall = await retrieveChatMemory({ groupId: chat.memoryGroupId, queries: [], input: "" });
    expect(recall.facts).toContain("Mara keeps a blue mug");
    expect(recall.facts).not.toContain("Historical chess promise");

    const initial = await expectJson<{ chats: Array<{ id: string; say: string }> }>(await chatsGet(apiRequest("/api/chats"), routeCtx()));
    expect(initial.chats.find((c) => c.id === chat.id)?.say).toBe("Something left to talk about");
    // Without a generic conversation thread, the historic plan milestone alone cannot summon a nudge.
    await db().update(characterChatState).set({ openLoops: [] })
      .where(and(eq(characterChatState.chatId, chat.id), eq(characterChatState.characterId, ids.character)));
    const emptyHub = await expectJson<{ chats: Array<{ id: string; say: string }> }>(await chatsGet(apiRequest("/api/chats"), routeCtx()));
    expect(emptyHub.chats.find((c) => c.id === chat.id)?.say).toBe("");
    const sent = await chatSend(postReq(chat.id, { content: "Rain check? Let's leave chess for another day." }), ctx(chat.id));
    expect(sent.status).toBe(200);
    await drainStream(sent);
    const skipped = await timeSkip(apiRequest(`/api/chats/${chat.id}/time-skip`, { body: { amount: "moments" } }), ctx(chat.id));
    expect(skipped.status).toBe(200);
    const reply = await chatSend(postReq(chat.id, { content: "I'm back. How are you?" }), ctx(chat.id));
    expect(reply.status).toBe(200);
    await drainStream(reply);
    const reopened = await chatGet(getReq(chat.id), ctx(chat.id));
    expect(reopened.status).toBe(200);
    const snapshot = await expectJson<Record<string, unknown>>(await stateGet(apiRequest(`/api/chats/${chat.id}/state`), ctx(chat.id)));
    expect(snapshot).not.toHaveProperty("plans");
    const [preserved] = await db().select({ plans: characterChats.plans, clock: characterChats.clockMinutes }).from(characterChats).where(eq(characterChats.id, chat.id));
    expect(preserved?.plans).toEqual(historicalPlans);
    expect(preserved?.clock).toBeGreaterThan(2);
    const state = await loadChatState(chat.id, ids.character);
    expect(state?.milestones.filter((m) => m.kind === "plan_missed" || m.kind === "plan_kept")).toEqual([historicMilestone]);
    expect(state?.lastMemoryTrace.retrievedFacts).not.toContain("Historical chess promise");
    expect((await rows(chat.id)).filter((m) => m.role === "user")).toHaveLength(2);
  });

  it("404s for a chat the user does not own", async () => {
    const res = await chatSend(postReq(ids.otherChat, { content: "hi" }), ctx(ids.otherChat));
    expect(res.status).toBe(404);
  });

  it("400s on an empty message", async () => {
    const res = await chatSend(postReq(ids.chat, { content: "   " }), ctx(ids.chat));
    expect(res.status).toBe(400);
  });
});

registerChatTranscriptCases({ ready, authState, ids });

describe.runIf(ready)("one exchange in flight per chat (codebase-review A6)", () => {
  it("409s while the chat lock is held, without inserting the second user line, then recovers", async () => {
    // Hold the exact lock the pipeline acquires — deterministic stand-in for a
    // still-streaming first exchange (racing two real streams is timing-flaky).
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const held = tryKeyedLock(`chat_exchange:${ids.chat}`, () => gate);
    expect(held).not.toBeNull();

    const before = await messageCount(ids.chat);
    const busy = await chatSend(postReq(ids.chat, { content: "double send" }), ctx(ids.chat));
    await expectApiError(busy, 409, "chat_busy");
    expect(await messageCount(ids.chat)).toBe(before); // rejected before the user line landed

    release();
    await held;
    const ok = await chatSend(postReq(ids.chat, { content: "after release" }), ctx(ids.chat));
    expect(ok.status).toBe(200);
    await drainStream(ok);
  });
});

describe.runIf(ready)("memory-choice semantics (D7)", () => {
  it("shared chats share a group, fresh mints an island, and delete purges only unreferenced groups", async () => {
    // A dedicated character so this test owns its whole memory-group history.
    const [nyx] = await db().insert(characters).values({ ownerId: authState.user.id, name: "Nyx", profile: {} }).returning();
    if (!nyx) throw new Error("failed to seed character");

    const first = await createChat(nyx.id, "shared"); // no prior chats ⇒ mints a group
    const sibling = await createChat(nyx.id, "shared"); // continues the shared history
    const island = await createChat(nyx.id, "fresh"); // a clean-slate AU
    expect(sibling.memoryGroupId).toBe(first.memoryGroupId);
    expect(island.memoryGroupId).not.toBe(first.memoryGroupId);

    // Durable memory keyed by group (facts.chat_memory_group_id, session NULL).
    await db().insert(facts).values({ chatMemoryGroupId: first.memoryGroupId, kind: "knowledge", subjectName: "nyx", text: "the player brings nyx tea every visit" });
    await db().insert(facts).values({ chatMemoryGroupId: island.memoryGroupId, kind: "knowledge", subjectName: "nyx", text: "in this universe nyx has never met the player" });

    // chat_visual_cues is chat_visual_memory's sibling — same memory-group key,
    // no FK either — so it has to be purged on the same !survivor condition or
    // it orphans the same way (#210).
    await db().insert(chatVisualCues).values({ memoryGroupId: first.memoryGroupId, viewpointId: authState.user.id, subjectId: nyx.id, cues: {} });
    await db().insert(chatVisualCues).values({ memoryGroupId: island.memoryGroupId, viewpointId: authState.user.id, subjectId: nyx.id, cues: {} });

    // Deleting the only chat of a group purges the group's memory…
    expect((await chatDelete(delReq(island.id), ctx(island.id))).status).toBe(200);
    expect(await factCount(island.memoryGroupId)).toBe(0);
    expect(await factCount(first.memoryGroupId)).toBe(1);
    expect(await cueCount(island.memoryGroupId)).toBe(0);
    expect(await cueCount(first.memoryGroupId)).toBe(1);

    // …but deleting one of two shared-history siblings keeps the relationship's memory alive…
    expect((await chatDelete(delReq(sibling.id), ctx(sibling.id))).status).toBe(200);
    expect(await factCount(first.memoryGroupId)).toBe(1);
    expect(await cueCount(first.memoryGroupId)).toBe(1);

    // …until the last referencing conversation goes.
    expect((await chatDelete(delReq(first.id), ctx(first.id))).status).toBe(200);
    expect(await factCount(first.memoryGroupId)).toBe(0);
    expect(await cueCount(first.memoryGroupId)).toBe(0);
  });
});

describe.runIf(ready)("DELETE /api/characters/:id — conversations go through deleteChat (deletion-leak audit 2026-07-10)", () => {
  it("hard-deletes the character's chats: transcript gone, memory group purged, no orphaned rows", async () => {
    const [vex] = await db().insert(characters).values({ ownerId: authState.user.id, name: "Vex", profile: {} }).returning();
    if (!vex) throw new Error("failed to seed character");
    const chat = await createChat(vex.id, "shared");
    await insertMessage(chat.id, "user", "hello");
    await insertMessage(chat.id, "assistant", "hi there");
    await db()
      .insert(facts)
      .values({ chatMemoryGroupId: chat.memoryGroupId, kind: "knowledge", subjectName: "vex", text: "vex likes rooftop rain" });
    plantedGroups.push(chat.memoryGroupId); // afterAll safety net if this test fails mid-way

    const res = await characterDelete(
      apiRequest(`/api/characters/${vex.id}`, { method: "DELETE" }),
      routeCtx({ id: vex.id }),
    );
    expect(res.status).toBe(200);

    // Pre-fix, deleting the character cascaded participants/state away and stranded the
    // chat row + transcript + memory group (the 2026-07-10 audit's leak) — invisible in
    // the hub (it inner-joins participants) but fully stored.
    const [chatRow] = await db()
      .select({ id: characterChats.id })
      .from(characterChats)
      .where(eq(characterChats.id, chat.id))
      .limit(1);
    expect(chatRow).toBeUndefined();
    expect(await messageCount(chat.id)).toBe(0);
    expect(await factCount(chat.memoryGroupId)).toBe(0);
  });

  it("keeps a Gallery-listable image with a dangling entity_id and drops the avatar and hidden identity asset (#284)", async () => {
    // Falsified against the pre-#284 route, which called `deleteEntityImages("character", …)`
    // and hard-deleted every image row filed under the character — Gallery-visible art
    // included; and falsified again against the interim fix that left `avatar` alongside
    // `portrait_variant`/`scene` as a survivor, when an avatar is reachable only through
    // the character's own portrait studio (dead with the character) and is not Gallery
    // history. The rule: an image survives its character iff its kind is Gallery-listable
    // (`GALLERY_IMAGE_KINDS` — scene, portrait_variant, entity); everything else, avatar
    // included, is purged by `deleteNonGalleryCharacterImages` in one call.
    const [gwen] = await db().insert(characters).values({ ownerId: authState.user.id, name: "Gwen", profile: {} }).returning();
    if (!gwen) throw new Error("failed to seed character");
    const chat = await createChat(gwen.id, "shared");
    plantedGroups.push(chat.memoryGroupId);

    const image = (kind: "portrait_variant" | "avatar" | "identity_face_crop") =>
      canonicalImageRow({
        ownerId: authState.user.id,
        kind,
        entityKind: "character" as const,
        entityId: gwen.id,
        status: "ready" as const,
      });
    const [visible] = await db().insert(images).values(image("portrait_variant")).returning({ id: images.id });
    const [avatar] = await db().insert(images).values(image("avatar")).returning({ id: images.id });
    const [hidden] = await db().insert(images).values(image("identity_face_crop")).returning({ id: images.id });
    if (!visible || !avatar || !hidden) throw new Error("failed to seed image fixtures");

    const res = await characterDelete(
      apiRequest(`/api/characters/${gwen.id}`, { method: "DELETE" }),
      routeCtx({ id: gwen.id }),
    );
    expect(res.status).toBe(200);

    expect(await db().select({ id: characterChats.id }).from(characterChats).where(eq(characterChats.id, chat.id))).toHaveLength(0);

    // The Gallery-listable row survives immediately — nothing in the route ever queues
    // its removal, so no polling is needed for this half of the assertion.
    const [survivingRow] = await db().select({ entityId: images.entityId }).from(images).where(eq(images.id, visible.id)).limit(1);
    expect(survivingRow?.entityId).toBe(gwen.id); // dangling: the character row is gone, the pointer is not.

    // `deleteNonGalleryCharacterImages` runs fire-and-forget (`void … .catch(...)`), so
    // poll for it to land rather than racing it — one call purges both the avatar and the
    // hidden identity asset, so both are asserted together.
    await vi.waitFor(async () => {
      const remaining = await db()
        .select({ id: images.id })
        .from(images)
        .where(inArray(images.id, [avatar.id, hidden.id]));
      expect(remaining).toHaveLength(0);
    });
  });

  it("leaves another owner's conversation intact when the character anomalously participates in it", async () => {
    // The cross-owner participant row violates today's "chat owner == character owner"
    // invariant, so it is seeded directly — no route can produce it. That is the shape
    // the owner-scoped participant join in character DELETE hardens against.
    const [mole] = await db().insert(characters).values({ ownerId: authState.user.id, name: "Mole", profile: {} }).returning();
    if (!mole) throw new Error("failed to seed character");
    const [foreignChat] = await db().insert(characterChats).values({ ownerId: ids.otherUser }).returning({ id: characterChats.id });
    if (!foreignChat) throw new Error("failed to seed foreign chat");
    const foreignGroup = newId();
    await db().insert(chatParticipants).values([
      { chatId: foreignChat.id, characterId: ids.otherCharacter, memoryGroupId: foreignGroup, sort: 0 },
      { chatId: foreignChat.id, characterId: mole.id, memoryGroupId: foreignGroup, sort: 1 },
    ]);
    await insertMessage(foreignChat.id, "user", "the other owner's transcript");
    await db()
      .insert(facts)
      .values({ chatMemoryGroupId: foreignGroup, kind: "knowledge", subjectName: "other", text: "the other owner's memory" });
    plantedGroups.push(foreignGroup);

    const res = await characterDelete(
      apiRequest(`/api/characters/${mole.id}`, { method: "DELETE" }),
      routeCtx({ id: mole.id }),
    );
    expect(res.status).toBe(200);

    // The owned character is gone; the foreign conversation, its transcript and its
    // memory survive (the traversal skipped it, and `deleteChat` would have refused).
    expect(await db().select({ id: characters.id }).from(characters).where(eq(characters.id, mole.id))).toHaveLength(0);
    expect(await db().select({ id: characterChats.id }).from(characterChats).where(eq(characterChats.id, foreignChat.id))).toHaveLength(1);
    expect(await messageCount(foreignChat.id)).toBe(1);
    expect(await factCount(foreignGroup)).toBe(1);
  });

  it("deleteChat refuses a chat the caller does not own: no-op plus a warn diagnostic (docs/resilience.md)", async () => {
    const [foreignChat] = await db().insert(characterChats).values({ ownerId: ids.otherUser }).returning({ id: characterChats.id });
    if (!foreignChat) throw new Error("failed to seed foreign chat");
    await db().insert(chatParticipants).values({ chatId: foreignChat.id, characterId: ids.otherCharacter, memoryGroupId: newId() });
    await insertMessage(foreignChat.id, "user", "still here");

    const warnSpy = vi.spyOn(log, "warn").mockImplementation(() => undefined);
    try {
      await deleteChat(foreignChat.id, authState.user.id);
      expect(warnSpy).toHaveBeenCalledWith(
        "engine.chat",
        expect.any(String),
        expect.objectContaining({ code: "chat.delete_denied", chatId: foreignChat.id, ownerId: authState.user.id }),
      );
    } finally {
      warnSpy.mockRestore();
    }
    expect(await db().select({ id: characterChats.id }).from(characterChats).where(eq(characterChats.id, foreignChat.id))).toHaveLength(1);
    expect(await messageCount(foreignChat.id)).toBe(1);
  });
});

registerChatReplyTakeCases({ ready, authState, ids, plantMemory });

describe.runIf(ready)("message delete reconciles provenanced memory", () => {
  it("retracts the fact and deletes the episode sourced from the snipped assistant line", async () => {
    const chat = await createChat(ids.character);
    const messageId = await insertMessage(chat.id, "assistant", "she admits she's afraid of storms");
    await plantMemory(chat.memoryGroupId, messageId);

    const res = await msgDelete(delMsgReq(chat.id, messageId), msgCtx(chat.id, messageId));
    const body = await expectJson<{ deleted: true; continuity: { memory: string } }>(res, 200);
    expect(body.continuity.memory).toBe("reconciled");

    // The reconcile is AWAITED inside the delete (a later send must not be able to
    // retrieve the snipped line's memory), so the response IS the synchronization
    // point — assert directly rather than polling behind a fire-and-forget.
    const [fact] = await db().select({ status: facts.status }).from(facts).where(eq(facts.sourceMessageId, messageId));
    expect(fact?.status).toBe("retracted");
    expect(await db().select({ id: episodes.id }).from(episodes).where(eq(episodes.sourceMessageId, messageId))).toHaveLength(0);
  });
});

/** The slice of the repair envelope the memory cases below read. */
interface MemoryContinuity {
  memory: string;
  diagnostics: string[];
}

/**
 * A player line answered by a reply whose extraction is already on file — the
 * shape thread 2 is about: nothing is anchored on the player row, but the reply's
 * facts and episode were extracted from BOTH halves.
 */
async function plantAnsweredExchange(): Promise<{ chatId: string; userId: string; replyId: string }> {
  const chat = await createChat(ids.character);
  const userId = await insertMessage(chat.id, "user", "my name is Alice", new Date(1_700_000_100_000));
  const replyId = await insertMessage(chat.id, "assistant", "nice to meet you, Alice", new Date(1_700_000_101_000));
  await plantMemory(chat.memoryGroupId, replyId);
  return { chatId: chat.id, userId, replyId };
}

/**
 * The reply's planted extraction is gone AND the envelope says nothing replaced
 * it: the suite runs in demo mode, so the scribe is skipped
 * (`chat_archivist.degraded`) and the honest outcome is `degraded`, never
 * `reextracted`.
 */
async function expectRetractedAndDegraded(continuity: MemoryContinuity, replyId: string): Promise<void> {
  expect(continuity.memory).toBe("degraded");
  expect(continuity.diagnostics).toContain("chat_archivist.degraded");
  expect(continuity.diagnostics).toContain("chat_continuity.memory.degraded");

  const [fact] = await db().select({ status: facts.status }).from(facts).where(eq(facts.sourceMessageId, replyId));
  expect(fact?.status).toBe("retracted");
  expect(await db().select({ id: episodes.id }).from(episodes).where(eq(episodes.sourceMessageId, replyId))).toHaveLength(0);
}

describe.runIf(ready)("a player line's memory lives on the reply that answered it", () => {
  it("retracts the following reply's extraction when the player's line is EDITED", async () => {
    const { chatId, userId, replyId } = await plantAnsweredExchange();

    const res = await msgPatch(patchMsgReq(chatId, userId, { content: "my name is Bob" }), msgCtx(chatId, userId));
    const body = await expectJson<{ id: string; continuity: MemoryContinuity }>(res, 200);

    // Without this the Alice fact stays active and retrievable behind the Bob line.
    await expectRetractedAndDegraded(body.continuity, replyId);
  });

  it("retracts the following reply's extraction when the player's line is DELETED", async () => {
    const { chatId, userId, replyId } = await plantAnsweredExchange();

    const res = await msgDelete(delMsgReq(chatId, userId), msgCtx(chatId, userId));
    const body = await expectJson<{ deleted: true; continuity: MemoryContinuity }>(res, 200);

    await expectRetractedAndDegraded(body.continuity, replyId);
  });

  it("leaves an earlier exchange alone when the edited player line has no reply yet", async () => {
    const chat = await createChat(ids.character);
    const earlierReply = await insertMessage(chat.id, "assistant", "an earlier answer", new Date(1_700_000_200_000));
    await plantMemory(chat.memoryGroupId, earlierReply);
    const newest = await insertMessage(chat.id, "user", "and one more thing", new Date(1_700_000_201_000));

    const res = await msgPatch(patchMsgReq(chat.id, newest, { content: "and one more thing, actually" }), msgCtx(chat.id, newest));
    const body = await expectJson<{ id: string; continuity: MemoryContinuity }>(res, 200);

    expect(body.continuity.memory).toBe("unaffected"); // no exchange used this line as either half
    const [fact] = await db().select({ status: facts.status }).from(facts).where(eq(facts.sourceMessageId, earlierReply));
    expect(fact?.status).toBe("active");
    expect(await db().select({ id: episodes.id }).from(episodes).where(eq(episodes.sourceMessageId, earlierReply))).toHaveLength(1);
  });
});

describe.runIf(ready)("the message routes resolve the persona BEFORE the transcript write", () => {
  it("500s with the row unchanged when the persona store is down", async () => {
    const chat = await createChat(ids.character);
    const messageId = await insertMessage(chat.id, "assistant", "the line as it stands", new Date(1_700_000_300_000));
    // The unhandled-handler path log-errors by design; silence it rather than let
    // an expected failure read as a broken suite.
    const errorSpy = vi.spyOn(log, "error").mockImplementation(() => undefined);
    vi.mocked(resolveChatPersona).mockRejectedValueOnce(new Error("persona store down"));

    try {
      const res = await msgPatch(patchMsgReq(chat.id, messageId, { content: "a rewrite that must not land" }), msgCtx(chat.id, messageId));
      // withRoute turns a thrown handler error into the 500 `internal` envelope.
      await expectApiError(res, 500, "internal");
    } finally {
      errorSpy.mockRestore();
    }

    // The whole point: nothing committed, so no derivative is left quoting a line
    // the repair never got to run against.
    const [row] = await db()
      .select({ content: characterChatMessages.content })
      .from(characterChatMessages)
      .where(eq(characterChatMessages.id, messageId));
    expect(row?.content).toBe("the line as it stands");
  });
});

registerChatReplyRerunCases({ ready, ids });

registerChatCastCases({ ready, authState, ids });

// ---------------------------------------------------------------------------
// Narrator Prompt Lab — the selection reaches a real exchange (slice 7)
// ---------------------------------------------------------------------------

/** The newest assistant reply's parsed `meta.narratorRun`, or null while absent. */
async function latestNarratorRun(chatId: string): Promise<NarratorRunProvenance | null> {
  const [row] = await db()
    .select({ meta: characterChatMessages.meta })
    .from(characterChatMessages)
    .where(and(eq(characterChatMessages.chatId, chatId), eq(characterChatMessages.role, "assistant")))
    .orderBy(desc(characterChatMessages.createdAt), desc(characterChatMessages.id))
    .limit(1);
  const run = (row?.meta as { narratorRun?: unknown } | null | undefined)?.narratorRun;
  return run === undefined ? null : narratorRunProvenanceSchema.parse(run);
}

describe.runIf(ready)("narrator prompt selection → exchange provenance", () => {
  /**
   * The one end-to-end proof that a Prompt Lab selection reaches a REAL
   * exchange. The service suite (narrator-prompts.int.test.ts) owns resolution
   * semantics and the prompt suites own what an override renders; what neither
   * can see is the WIRING — chat-pipeline resolving the source under the
   * exchange lock, threading it into the build, and stamping the reply's
   * `meta.narratorRun` from it. Kills the pipeline that resolves but never
   * consumes (or stamps the fresh resolution backwards onto history): every
   * pure test passes under that bug, and the owner's A/B comparison silently
   * labels both replies with the wrong prompt.
   */
  it("stamps each reply with the run that wrote it; a selection applies from the next exchange only", async () => {
    const chat = await createChat(ids.character);

    // Exchange 1 — no selection: the reply is stamped as a production run.
    const first = await chatSend(postReq(chat.id, { content: "Hello out there" }), ctx(chat.id));
    expect(first.status).toBe(200);
    await drainStream(first);
    const production = await pollUntil(() => latestNarratorRun(chat.id));
    expect(production).toMatchObject({ lane: "legacy_chat", promptSource: "production" });
    expect(production?.templateId).toBeUndefined();

    // Select a test template mid-conversation (the manual A/B workflow).
    const created = await createNarratorPromptTemplate(authState.user.id, {
      name: "Exchange Provenance",
      notes: "",
      body: "You are the narrator. Resolve the immediate beat before advancing the scene.",
    });
    expect(created.ok).toBe(true);
    if (!created.ok) return;
    expect(await setChatNarratorPromptSelection(authState.user.id, chat.id, created.value.id)).toMatchObject({
      ok: true,
    });

    // Exchange 2 — the NEXT exchange resolves the selection and records the
    // exact revision, so the take browser can later tell the two replies apart.
    const second = await chatSend(postReq(chat.id, { content: "And once more" }), ctx(chat.id));
    expect(second.status).toBe(200);
    await drainStream(second);
    const test = await pollUntil(async () => {
      const run = await latestNarratorRun(chat.id);
      return run?.promptSource === "test" ? run : null;
    });
    expect(test).toMatchObject({
      lane: "legacy_chat",
      promptSource: "test",
      templateId: created.value.id,
      revisionId: created.value.currentRevisionId,
      revision: 1,
      instructionHash: created.value.bodyHash,
      mode: "instruction_override_v1",
    });

    // The first reply keeps the provenance of the run that wrote IT — selecting
    // a template is never stamped backwards onto history.
    const transcript = await db()
      .select({ meta: characterChatMessages.meta })
      .from(characterChatMessages)
      .where(and(eq(characterChatMessages.chatId, chat.id), eq(characterChatMessages.role, "assistant")))
      .orderBy(characterChatMessages.createdAt, characterChatMessages.id);
    expect(transcript).toHaveLength(2);
    const firstRun = narratorRunProvenanceSchema.parse(
      (transcript[0]?.meta as { narratorRun?: unknown }).narratorRun,
    );
    expect(firstRun.promptSource).toBe("production");
    // Two different assemblies, each identified by its own hash.
    expect(firstRun.assembledSystemHash).not.toBe(test?.assembledSystemHash);
  });
});
