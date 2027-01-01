import { and, eq } from "drizzle-orm";
import type { NextRequest } from "next/server";
import { describe, expect, it } from "vitest";
import { assistantReplyMeta } from "@/contracts/turns/chat-message-meta";
import { newId } from "@/lib/ids";
import { characterChatMessages, characterChatState, characters, db, episodes, facts, items } from "@/server/db";
import {
  loadChatState,
  loadPreExchangeState,
  persistAssistantReply,
  replyTakesSchema,
  submitChatMessage,
  tryKeyedLock,
  type ReplyTakes,
} from "@/server/engine";
import { apiRequest, drainStream, expectApiError, expectJson, routeCtx, type TestAuthState } from "@/server/test-support";
import { POST as chatsCreate } from "../route";
import { DELETE as chatDelete, GET as chatGet, POST as chatSend } from "../[chatId]/route";
import { PATCH as takePatch } from "../[chatId]/messages/[messageId]/take/route";
import { PATCH as statePatch } from "../[chatId]/state/route";
import { PATCH as inspectorStatePatch } from "../../admin/self/chat-inspector/[chatId]/participants/[characterId]/state/route";
import { ctx, msgCtx, createReq, postReq, getReq, delReq, stateReq, createChat, insertMessage, rows, fullRows } from "./route-fixtures";

const inspectorCtx = (chatId: string, characterId: string) => routeCtx({ chatId, characterId });

// Engine/debug fields (design #603, docs/openapi/chat-state/README.md): the
// aggregate route 410s `inspector_state_moved` for these now — the admin
// self-inspector participant-state resource addresses the member by path
// segment, not by `?characterId=`.
const inspectorStateReq = (chatId: string, characterId: string, body: unknown): NextRequest =>
  apiRequest(`/api/admin/self/chat-inspector/${chatId}/participants/${characterId}/state`, {
    method: "PATCH",
    body,
  });

const takeReq = (chatId: string, messageId: string, body: unknown): NextRequest =>
  apiRequest(`/api/chats/${chatId}/messages/${messageId}/take`, { method: "PATCH", body });

async function createGroupChat(characterIds: string[]): Promise<{ id: string; memoryGroupId: string }> {
  const res = await chatsCreate(createReq({ characterIds, memory: "fresh" }), routeCtx());
  return expectJson<{ id: string; memoryGroupId: string }>(res, 201);
}

/** The chat's single assistant reply row with its parsed takes (regenerate updates in place). */
async function assistantReply(chatId: string): Promise<{ id: string; content: string; takes: ReplyTakes }> {
  const [row] = await db()
    .select({ id: characterChatMessages.id, content: characterChatMessages.content, takes: characterChatMessages.takes })
    .from(characterChatMessages)
    .where(and(eq(characterChatMessages.chatId, chatId), eq(characterChatMessages.role, "assistant")))
    .limit(1);
  if (!row) throw new Error("no assistant reply row");
  return { id: row.id, content: row.content, takes: replyTakesSchema.parse(row.takes ?? {}) };
}

async function roleCounts(chatId: string): Promise<{ user: number; assistant: number }> {
  const all = await rows(chatId);
  return {
    user: all.filter((m) => m.role === "user").length,
    assistant: all.filter((m) => m.role === "assistant").length,
  };
}

async function stateAffinity(chatId: string): Promise<number | null> {
  const [row] = await db()
    .select({ regard: characterChatState.regard })
    .from(characterChatState)
    .where(eq(characterChatState.chatId, chatId))
    .limit(1);
  return row?.regard ?? null;
}

export function registerChatReplyTakeCases({ ready, authState, ids, plantMemory }: {
  ready: boolean;
  authState: TestAuthState;
  ids: Readonly<{ character: string }>;
  plantMemory: (groupId: string, messageId: string) => Promise<void>;
}): void {
  describe.runIf(ready)("POST /api/chats/:chatId — kind=regenerate (another take)", () => {
    it("replaces the reply in place, keeps the old take browsable, rolls back state, and retracts the old take's memory", async () => {
      const chat = await createChat(ids.character);
      // A stored state BEFORE the first exchange gives the pre-exchange snapshot a
      // distinctive value to roll back to (the demo pulse degrades to drift-only,
      // and drift never moves regard, so it only moves via PATCH here).
      expect((await statePatch(stateReq(chat.id, { regard: 10 }), ctx(chat.id))).status).toBe(200);

      await drainStream(await chatSend(postReq(chat.id, { content: "Tell me a secret" }), ctx(chat.id)));
      const reply = await assistantReply(chat.id);
      // Make take 1 distinguishable (demo replies are deterministic) and plant the
      // memory the archivist would have extracted from it (demo mode skips it).
      await db().update(characterChatMessages).set({ content: "OLD TAKE" }).where(eq(characterChatMessages.id, reply.id));
      await plantMemory(chat.memoryGroupId, reply.id);
      // Perturb the state AFTER the exchange — the exact drift+pulse effects a
      // regenerate must not double-apply.
      expect((await statePatch(stateReq(chat.id, { regard: 77 }), ctx(chat.id))).status).toBe(200);

      const res = await chatSend(postReq(chat.id, { kind: "regenerate" }), ctx(chat.id));
      expect(res.status).toBe(200);
      expect(await drainStream(res)).toContain("Demo mode");

      const after = await assistantReply(chat.id);
      expect(after.id).toBe(reply.id); // updated in place, never a new row
      expect(after.content).not.toBe("OLD TAKE");
      expect(after.content).toContain("[Mara]");
      expect(after.takes.takes).toHaveLength(2);
      expect(after.takes.takes[0]?.content).toBe("OLD TAKE"); // seeded lazily on the first regenerate
      expect(after.takes.activeId).toBe(after.takes.takes[1]?.id); // the fresh take is active
      expect(after.takes.takes[1]?.content).toBe(after.content); // content mirrors the active take

      // Memory rollback: the old take's fact retracted, its episode gone.
      const [fact] = await db().select({ status: facts.status }).from(facts).where(eq(facts.sourceMessageId, reply.id));
      expect(fact?.status).toBe("retracted");
      expect(await db().select({ id: episodes.id }).from(episodes).where(eq(episodes.sourceMessageId, reply.id))).toHaveLength(0);

      // State rollback: the post-exchange perturbation (77) is undone; the
      // pre-exchange snapshot value (10) is back.
      expect(await stateAffinity(chat.id)).toBe(10);

      // No stray rows: still exactly one user line + one reply.
      expect(await roleCounts(chat.id)).toEqual({ user: 1, assistant: 1 });
    });

    it("restores and re-snapshots every roster member from the same exchange boundary", async () => {
      const [nia, oren] = await db()
        .insert(characters)
        .values([
          { ownerId: authState.user.id, name: "Nia", profile: {} },
          { ownerId: authState.user.id, name: "Oren", profile: {} },
        ])
        .returning();
      if (!nia || !oren) throw new Error("failed to seed group members");

      const chat = await createGroupChat([ids.character, nia.id, oren.id]);
      const members = [
        { id: ids.character, name: "Mara", regard: 11 },
        { id: nia.id, name: "Nia", regard: 22 },
        { id: oren.id, name: "Oren", regard: 33 },
      ];
      const [shirt] = await db().insert(items).values({
        ownerId: authState.user.id, kind: "clothing", name: "Rollback shirt", definition: { coverage: ["chest"] },
      }).returning({ id: items.id });
      if (!shirt) throw new Error("missing wardrobe fixture");
      const baselines = new Map<string, NonNullable<Awaited<ReturnType<typeof loadChatState>>>>();

      // Give every participant a distinctive, valid state before the exchange. The
      // exchange snapshot must preserve the whole object, not only relationship meters.
      for (const [index, member] of members.entries()) {
        const patched = await statePatch(
          stateReq(
            chat.id,
            {
              regard: member.regard,
              familiarity: index + 3,
              mindNote: `baseline-${member.name}`,
              wornItemIds: [shirt.id],
            },
            member.id,
          ),
          ctx(chat.id),
        );
        expect(patched.status).toBe(200);
        // Engine/debug fields moved to the inspector resource (design #603); the
        // aggregate route 410s them now. Addressed by path segment, not by query.
        const patchedInspector = await inspectorStatePatch(
          inspectorStateReq(chat.id, member.id, {
            memoryQueries: [`baseline-query-${member.name}`],
            openLoops: [`baseline-loop-${member.name}`],
            surfacedCues: { energy: `baseline-band-${member.name}` },
            callbackHistory: [{ ref: `baseline-callback-${member.name}`, atClockMinutes: index }],
          }),
          inspectorCtx(chat.id, member.id),
        );
        expect(patchedInspector.status).toBe(200);
        const baseline = await loadChatState(chat.id, member.id);
        if (!baseline) throw new Error(`missing baseline for ${member.name}`);
        baselines.set(member.id, baseline);
      }

      await drainStream(
        await chatSend(postReq(chat.id, { content: "Mara, Nia, and Oren: tell me what happened." }), ctx(chat.id)),
      );

      // The first settle records an anchor for PRIMARY and non-primary members alike.
      for (const member of members) {
        expect(await loadPreExchangeState(chat.id, member.id)).toEqual({
          found: true,
          state: baselines.get(member.id),
        });
      }

      // Simulate every category of discarded-take contamination with valid state:
      // scalar, note, wardrobe, retrieval carry-over, open loop, cue and callback ring.
      for (const [index, member] of members.entries()) {
        const marker = `DISCARDED-${member.name}`;
        const patched = await statePatch(
          stateReq(
            chat.id,
            {
              regard: 90 + index,
              mindNote: marker,
              wornItemIds: [],
            },
            member.id,
          ),
          ctx(chat.id),
        );
        expect(patched.status).toBe(200);
        const patchedInspector = await inspectorStatePatch(
          inspectorStateReq(chat.id, member.id, {
            memoryQueries: [marker],
            openLoops: [marker],
            surfacedCues: { energy: marker },
            callbackHistory: [{ ref: marker, atClockMinutes: 99 }],
          }),
          inspectorCtx(chat.id, member.id),
        );
        expect(patchedInspector.status).toBe(200);
        await db()
          .update(characterChatState)
          .set({
            relationshipHistory: [
              { at: new Date(0).toISOString(), clockMinutes: 99, regard: 99, band: marker, familiarity: 99 },
            ],
            milestones: [{ at: new Date(0).toISOString(), kind: "player_marked", label: marker }],
            feeling: {
              current: { label: "angry", intensity: 0.9, cause: marker },
              bruise: { remaining: 9 },
            },
            drives: [
              {
                want: marker,
                why: marker,
                secrecy: "open",
                progress: marker,
                revealed: false,
                resolved: false,
              },
            ],
          })
          .where(and(eq(characterChatState.chatId, chat.id), eq(characterChatState.characterId, member.id)));
      }

      const regenerated = await chatSend(postReq(chat.id, { kind: "regenerate" }), ctx(chat.id));
      expect(regenerated.status).toBe(200);
      await drainStream(regenerated);

      for (const [index, member] of members.entries()) {
        const baseline = baselines.get(member.id);
        expect(await loadPreExchangeState(chat.id, member.id)).toEqual({ found: true, state: baseline });
        const settled = await loadChatState(chat.id, member.id);
        if (!settled) throw new Error(`missing settled state for ${member.name}`);
        expect(JSON.stringify(settled)).not.toContain(`DISCARDED-${member.name}`);
        expect(settled.regard).not.toBe(90 + index);
        expect(settled.wornItemIds).toEqual([shirt.id]);
      }
    });

    it("caps browsable takes at 4 across repeated regenerates, newest take always active", async () => {
      const chat = await createChat(ids.character);
      await drainStream(await chatSend(postReq(chat.id, { content: "cap me" }), ctx(chat.id)));
      for (let i = 0; i < 4; i++) {
        const res = await chatSend(postReq(chat.id, { kind: "regenerate" }), ctx(chat.id));
        expect(res.status).toBe(200);
        await drainStream(res); // the exchange settles + the lock releases
      }
      const reply = await assistantReply(chat.id);
      // 5 takes were minted (the seed + 4 regenerates); the oldest was evicted.
      expect(reply.takes.takes).toHaveLength(4);
      expect(reply.takes.activeId).toBe(reply.takes.takes.at(-1)?.id);
      expect(reply.takes.takes.find((tk) => tk.id === reply.takes.activeId)?.content).toBe(reply.content);
    });

    it("400s nothing_to_regenerate on an empty chat", async () => {
      const chat = await createChat(ids.character);
      const res = await chatSend(postReq(chat.id, { kind: "regenerate" }), ctx(chat.id));
      await expectApiError(res, 400, "nothing_to_regenerate");
    });
  });

  describe.runIf(ready)("PATCH /api/chats/:chatId/messages/:messageId/take", () => {
    it("flips content to the picked take without minting one, and 404s a bogus takeId", async () => {
      const chat = await createChat(ids.character);
      await drainStream(await chatSend(postReq(chat.id, { content: "switch me" }), ctx(chat.id)));
      const reply = await assistantReply(chat.id);
      await db().update(characterChatMessages).set({ content: "FIRST TAKE" }).where(eq(characterChatMessages.id, reply.id));
      await drainStream(await chatSend(postReq(chat.id, { kind: "regenerate" }), ctx(chat.id)));

      const regenerated = await assistantReply(chat.id);
      const firstTake = regenerated.takes.takes[0];
      if (!firstTake) throw new Error("missing seeded take");
      expect(firstTake.content).toBe("FIRST TAKE");
      expect(regenerated.content).not.toBe("FIRST TAKE"); // the fresh take is displayed

      const res = await takePatch(takeReq(chat.id, reply.id, { takeId: firstTake.id }), msgCtx(chat.id, reply.id));
      expect((await expectJson<{ content: string }>(res, 200)).content).toBe("FIRST TAKE");

      const flipped = await assistantReply(chat.id);
      expect(flipped.content).toBe("FIRST TAKE"); // the row's content mirrors the pick
      expect(flipped.takes.activeId).toBe(firstTake.id);
      expect(flipped.takes.takes).toHaveLength(2); // switching never mints a take

      const bogus = await takePatch(takeReq(chat.id, reply.id, { takeId: "no-such-take" }), msgCtx(chat.id, reply.id));
      expect(bogus.status).toBe(404);
    });
  });

  describe.runIf(ready)("POST /api/chats/:chatId — kind=continue (go on)", () => {
    it("adds an assistant beat with no new user row and never persists the synthetic cue", async () => {
      const chat = await createChat(ids.character);
      await drainStream(await chatSend(postReq(chat.id, { content: "say more" }), ctx(chat.id)));
      expect(await roleCounts(chat.id)).toEqual({ user: 1, assistant: 1 });

      const res = await chatSend(postReq(chat.id, { kind: "continue" }), ctx(chat.id));
      expect(res.status).toBe(200);
      expect(await drainStream(res)).toContain("[Mara]");

      expect(await roleCounts(chat.id)).toEqual({ user: 1, assistant: 2 }); // a beat, not a turn
      // The one user row is still the player's line — the continue cue was never persisted.
      const all = await rows(chat.id);
      expect(all.filter((m) => m.role === "user").map((m) => m.content)).toEqual(["say more"]);
      // The beat is speaker-tagged like any reply.
      expect(all.filter((m) => m.role === "assistant").every((m) => m.speakerCharacterId === ids.character)).toBe(true);
    });
  });
}

export function registerChatReplyRerunCases({ ready, ids }: {
  ready: boolean;
  ids: Readonly<{ character: string }>;
}): void {
  describe.runIf(ready)("POST /api/chats/:chatId — kind=rerun (atomic re-send, data-loss-rerun fix)", () => {
    it("snips the latest reply, reuses its player guard row, and streams a fresh reply", async () => {
      const chat = await createChat(ids.character);
      await drainStream(await chatSend(postReq(chat.id, { content: "latest prompt" }), ctx(chat.id)));
      expect(await roleCounts(chat.id)).toEqual({ user: 1, assistant: 1 });
      const before = await fullRows(chat.id);
      const user1 = before.find((m) => m.role === "user");
      const oldReply = before.find((m) => m.role === "assistant");
      if (!user1 || !oldReply) throw new Error("missing latest exchange");

      const res = await chatSend(postReq(chat.id, { kind: "rerun", messageId: user1.id }), ctx(chat.id));
      expect(res.status).toBe(200);
      expect(await drainStream(res)).toContain("[Mara]");

      expect(await roleCounts(chat.id)).toEqual({ user: 1, assistant: 1 });
      const after = await fullRows(chat.id);
      const survivor = after.find((m) => m.role === "user");
      const freshReply = after.find((m) => m.role === "assistant");
      expect(survivor).toEqual(user1); // same id + byte-identical player line
      expect(freshReply?.id).not.toBe(oldReply.id);
    });

    it("stops an in-flight reply, re-acquires the lock, and completes the rerun", async () => {
      const chat = await createChat(ids.character);
      // Drive the pipeline directly and pull ONE token, so the exchange is genuinely
      // mid-stream: holding the lock and registered for abort (the route eagerly drains,
      // which would settle a demo reply before we could freeze it).
      const first = await submitChatMessage({
        chatId: chat.id,
        memoryGroupId: chat.memoryGroupId,
        character: { id: ids.character, name: "Mara", profile: {} },
        kind: "send",
        content: "hold the line",
      });
      if (!first.ok) throw new Error("first send was rejected");
      expect((await first.stream.next()).done).toBe(false); // mid-stream now
      const [user1] = await db()
        .select({ id: characterChatMessages.id })
        .from(characterChatMessages)
        .where(and(eq(characterChatMessages.chatId, chat.id), eq(characterChatMessages.role, "user")))
        .limit(1);
      if (!user1) throw new Error("no user line for the in-flight send");

      // Firing the rerun synchronously stops `first` (its first poll aborts the stream),
      // then it waits for the lock. Draining `first` lets it settle (as stopped) and drop
      // the lock, which the waiting rerun then acquires.
      const rerunPromise = submitChatMessage({
        chatId: chat.id,
        memoryGroupId: chat.memoryGroupId,
        character: { id: ids.character, name: "Mara", profile: {} },
        kind: "rerun",
        targetMessageId: user1.id,
      });
      let drainedFirst = "";
      for await (const chunk of first.stream) drainedFirst += chunk; // settle + release
      expect(drainedFirst).toContain("Demo mode"); // the stopped exchange streamed its content

      const rr = await rerunPromise;
      expect(rr.ok).toBe(true);
      if (!rr.ok) return;
      let drainedRerun = "";
      for await (const chunk of rr.stream) drainedRerun += chunk; // drain the fresh reply
      expect(drainedRerun).toContain("[Mara]");

      // The stopped exchange's reply was snipped; the rerun produced exactly one fresh reply
      // against the reused user line — no stray rows.
      expect(await roleCounts(chat.id)).toEqual({ user: 1, assistant: 1 });
      const after = await fullRows(chat.id);
      expect(after.find((m) => m.role === "user")?.id).toBe(user1.id); // reused, not re-inserted
      const [reply] = await db()
        .select({ meta: characterChatMessages.meta })
        .from(characterChatMessages)
        .where(and(eq(characterChatMessages.chatId, chat.id), eq(characterChatMessages.role, "assistant")))
        .limit(1);
      // Every legacy-lane reply is unconditionally stamped with the run that wrote
      // it (contracts/turns/chat-message-meta.ts, #193) — so the surviving row is
      // never bag-empty. What this case actually proves is the absence of the
      // `stopped` marker: the surviving reply is the completed rerun, not the
      // stopped partial.
      const meta = reply?.meta as { stopped?: unknown; narratorRun?: unknown } | null | undefined;
      expect(meta?.stopped).toBeUndefined();
      expect(meta?.narratorRun).toBeDefined();
    });

    it("409s chat_busy with the transcript byte-identical when the lock can't be re-acquired", async () => {
      const chat = await createChat(ids.character);
      await drainStream(await chatSend(postReq(chat.id, { content: "leave me be" }), ctx(chat.id)));
      const user1 = (await fullRows(chat.id)).find((m) => m.role === "user");
      if (!user1) throw new Error("missing user line");
      const before = await fullRows(chat.id);

      // Hold the exact lock and never release it within the (shrunk) wait window. There is
      // no registered in-flight reply, so the rerun's stop is a no-op and it can never win.
      let release!: () => void;
      const gate = new Promise<void>((resolve) => (release = resolve));
      const held = tryKeyedLock(`chat_exchange:${chat.id}`, () => gate);
      expect(held).not.toBeNull();

      const result = await submitChatMessage({
        chatId: chat.id,
        memoryGroupId: chat.memoryGroupId,
        character: { id: ids.character, name: "Mara", profile: {} },
        kind: "rerun",
        targetMessageId: user1.id,
        rerunLockWaitMs: 150, // keep the test fast — the null→chat_busy path is the point
      });
      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.code).toBe("chat_busy");
      expect(await fullRows(chat.id)).toEqual(before); // nothing deleted: same rows, ids, order

      release();
      await held;
    });

    it("rejects an absent / bogus / non-user / foreign rerun target and modifies nothing", async () => {
      const chat = await createChat(ids.character);
      await drainStream(await chatSend(postReq(chat.id, { content: "keep me" }), ctx(chat.id)));
      const asst = (await fullRows(chat.id)).find((m) => m.role === "assistant");
      if (!asst) throw new Error("missing assistant reply");
      const sibling = await createChat(ids.character);
      const foreignUserId = await insertMessage(sibling.id, "user", "sibling line");
      const before = await fullRows(chat.id);

      // (a) messageId omitted entirely → route validation 400.
      expect((await chatSend(postReq(chat.id, { kind: "rerun" }), ctx(chat.id))).status).toBe(400);
      // (b) a bogus id → invalid_rerun_target 400.
      const missing = await chatSend(postReq(chat.id, { kind: "rerun", messageId: "no-such-id" }), ctx(chat.id));
      await expectApiError(missing, 400, "invalid_rerun_target");
      // (c) an assistant line (not a player line) → 400.
      expect((await chatSend(postReq(chat.id, { kind: "rerun", messageId: asst.id }), ctx(chat.id))).status).toBe(400);
      // (d) a user line from a sibling conversation → 400 (scoped by chatId).
      expect((await chatSend(postReq(chat.id, { kind: "rerun", messageId: foreignUserId }), ctx(chat.id))).status).toBe(400);

      expect(await fullRows(chat.id)).toEqual(before); // not one attempt touched the transcript
      await chatDelete(delReq(sibling.id), ctx(sibling.id));
    });

    it("rolls back to the pre-exchange snapshot when the target is the latest exchange's prompt", async () => {
      const chat = await createChat(ids.character);
      expect((await statePatch(stateReq(chat.id, { regard: 12 }), ctx(chat.id))).status).toBe(200); // pre-exchange baseline
      await drainStream(await chatSend(postReq(chat.id, { content: "tell me" }), ctx(chat.id)));
      const user1 = (await fullRows(chat.id)).find((m) => m.role === "user");
      if (!user1) throw new Error("missing user line");
      expect((await statePatch(stateReq(chat.id, { regard: 80 }), ctx(chat.id))).status).toBe(200); // perturb AFTER

      const res = await chatSend(postReq(chat.id, { kind: "rerun", messageId: user1.id }), ctx(chat.id));
      expect(res.status).toBe(200);
      await drainStream(res);

      // The rerun IS the last exchange (its only successor was the newest reply), so it rolls
      // back the post-exchange perturbation to the snapshot, exactly like regenerate.
      expect(await stateAffinity(chat.id)).toBe(12);
    });

    it("reruns a prompt whose reply never persisted (zero successors) without a false rollback", async () => {
      const chat = await createChat(ids.character);
      expect((await statePatch(stateReq(chat.id, { regard: 12 }), ctx(chat.id))).status).toBe(200);
      await drainStream(await chatSend(postReq(chat.id, { content: "first" }), ctx(chat.id))); // settles: anchor holds regard 12
      expect((await statePatch(stateReq(chat.id, { regard: 64 }), ctx(chat.id))).status).toBe(200); // live state moves on
      // A failed exchange: the player line persisted but the model produced no text, so
      // no assistant row and no settle — exactly what a stream failure/timeout leaves.
      const orphanId = await insertMessage(chat.id, "user", "no reply came");

      const res = await chatSend(postReq(chat.id, { kind: "rerun", messageId: orphanId }), ctx(chat.id));
      expect(res.status).toBe(200);
      expect(await drainStream(res)).toContain("[Mara]");

      // The orphan line was reused (not re-inserted) and got its fresh reply.
      expect(await roleCounts(chat.id)).toEqual({ user: 2, assistant: 2 });
      const after = await fullRows(chat.id);
      expect(after.filter((m) => m.role === "user").map((m) => m.id)).toContain(orphanId);
      // No false rollback: the failed exchange never settled, so the rerun starts from
      // the LIVE state — the stored anchor (regard 12) belongs to the PREVIOUS exchange.
      expect(await stateAffinity(chat.id)).toBe(64);
    });

    it("rejects an earlier exchange with rerun_requires_branch and modifies nothing", async () => {
      const chat = await createChat(ids.character);
      expect((await statePatch(stateReq(chat.id, { regard: 5 }), ctx(chat.id))).status).toBe(200);
      await drainStream(await chatSend(postReq(chat.id, { content: "first" }), ctx(chat.id)));
      const user1 = (await fullRows(chat.id)).find((m) => m.role === "user" && m.content === "first");
      if (!user1) throw new Error("missing first user line");
      await drainStream(await chatSend(postReq(chat.id, { content: "second" }), ctx(chat.id)));
      expect((await statePatch(stateReq(chat.id, { regard: 90 }), ctx(chat.id))).status).toBe(200);
      const before = await fullRows(chat.id);

      const res = await chatSend(postReq(chat.id, { kind: "rerun", messageId: user1.id }), ctx(chat.id));
      await expectApiError(res, 400, "rerun_requires_branch");

      // No false rollback and no destructive reach-back: transcript and live state
      // remain exactly as they were until a real branch operation exists.
      expect(await fullRows(chat.id)).toEqual(before);
      expect(await stateAffinity(chat.id)).toBe(90);
    });
  });

  describe.runIf(ready)("stopped replies", () => {
    it("persists meta.stopped and the transcript GET carries it", async () => {
      const chat = await createChat(ids.character);
      const promptId = await insertMessage(chat.id, "user", "keep going");
      const replyId = newId();
      // A live mid-stream abort isn't deterministically reproducible through the
      // streaming Response, so the meta path is covered at the persist seam the
      // pipeline's settle uses when `stopChatReply` aborted the stream.
      await persistAssistantReply({
        id: replyId,
        chatId: chat.id,
        speakerCharacterId: ids.character,
        promptMessageId: promptId,
        content: '[Mara] "I was just about to—"',
        meta: assistantReplyMeta({ stopped: true }),
      });

      const got = await expectJson<{ messages: { id: string; meta: unknown }[] }>(
        await chatGet(getReq(chat.id), ctx(chat.id)),
      );
      const reply = got.messages.find((m) => m.id === replyId);
      expect(reply).toBeDefined();
      expect(reply?.meta).toEqual({ stopped: true });
    });
  });
}
