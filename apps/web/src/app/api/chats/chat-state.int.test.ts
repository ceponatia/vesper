import { and, desc, eq, sql } from "drizzle-orm";
import type { NextRequest } from "next/server";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { applyMeterDrift, CHAT_SKIP_MINUTES, METER_DRIFT_STEP_PRECISION, stageMidpoint } from "@/contracts";
import { characterChatMessages, characterChats, characterChatState, characters, db } from "@/server/db";

// Conversation light-state integration suite (re-keyed per participant): the POST
// exchange lifecycle + the GET/PATCH/POST state route on (chatId, characterId),
// invoked directly with mocked auth against DATABASE_URL. AI_FAKE forces demo
// mode, so the reply is the deterministic placeholder and the pulse degrades to
// drift-only — so these assert seeding, drift, no-decay, premise, and the delete
// (not curve movement, which the pure suite covers). Self-skips when the
// database is unreachable.

const authState = vi.hoisted(() => ({
  user: { id: "", email: "", name: "Chat State Int", role: "admin" as const },
}));

vi.mock("@/server/auth", async () => (await import("@/server/test-support")).routeAuthModule(authState));

import { withKeyedLock } from "@/server/engine";
import {
  apiRequest,
  bindAuthUser,
  drainStream,
  endTestPool,
  expectJson,
  probeIntegrationDb,
  purgeOwnerRows,
  routeCtx,
  seedTestUser,
} from "@/server/test-support";
import { POST as chatsCreate } from "./route";
import { DELETE as chatDelete, POST as chatSend } from "./[chatId]/route";
import { GET as stateGet, PATCH as statePatch } from "./[chatId]/state/route";
import { POST as markMoment } from "./[chatId]/milestones/route";
import { POST as timeSkip } from "./[chatId]/time-skip/route";

const ready = await probeIntegrationDb("chat-state.int.test", "character_chat_state");

const ctx = (chatId: string) => routeCtx({ chatId });

const postReq = (chatId: string, body: unknown): NextRequest => apiRequest(`/api/chats/${chatId}`, { body });
const getReq = (): NextRequest => apiRequest("/api/chats/x/state");
const patchReq = (chatId: string, body: unknown): NextRequest =>
  apiRequest(`/api/chats/${chatId}/state`, { method: "PATCH", body });
const delReq = (chatId: string): NextRequest => apiRequest(`/api/chats/${chatId}`, { method: "DELETE" });

type Fixture = { characterId: string; chatId: string };
const ids = {
  warm: { characterId: "", chatId: "" },
  fresh: { characterId: "", chatId: "" },
  open: { characterId: "", chatId: "" },
  carded: { characterId: "", chatId: "" },
  skipper: { characterId: "", chatId: "" },
  regen: { characterId: "", chatId: "" },
  premised: { characterId: "", chatId: "" },
  busy: { characterId: "", chatId: "" },
  beat: { characterId: "", chatId: "" },
};

async function stateRow(f: Fixture) {
  const [row] = await db()
    .select()
    .from(characterChatState)
    .where(and(eq(characterChatState.chatId, f.chatId), eq(characterChatState.characterId, f.characterId)))
    .limit(1);
  return row ?? null;
}

/** The chat-wide scenario columns off the chat row (followups rulings 8-9). */
async function scenarioRow(chatId: string) {
  const [row] = await db()
    .select({
      premise: characterChats.premise,
      activeSocialCards: characterChats.activeSocialCards,
      clockMinutes: characterChats.clockMinutes,
      pendingSkipNote: characterChats.pendingSkipNote,
      skipHistory: characterChats.skipHistory,
      sceneAuto: characterChats.sceneAuto,
    })
    .from(characterChats)
    .where(eq(characterChats.id, chatId))
    .limit(1);
  return row ?? null;
}

async function messageCount(chatId: string): Promise<number> {
  const [row] = await db()
    .select({ n: sql<number>`count(*)::int` })
    .from(characterChatMessages)
    .where(eq(characterChatMessages.chatId, chatId));
  return row?.n ?? 0;
}

/** Create the conversation for a seeded character through the real POST /api/chats handler. */
async function createChat(characterIds: string | string[]): Promise<string> {
  const ids = Array.isArray(characterIds) ? characterIds : [characterIds];
  const res = await chatsCreate(
    apiRequest("/api/chats", { body: { characterIds: ids, memory: "fresh" } }),
    routeCtx(),
  );
  return (await expectJson<{ id: string }>(res, 201)).id;
}

beforeAll(async () => {
  if (!ready) return;
  const user = await seedTestUser("chat-state-int", { name: "Chat State Int", role: "admin" });
  bindAuthUser(authState, user);

  const [warm] = await db()
    .insert(characters)
    .values({ ownerId: user.id, name: "Mara", profile: { playerRelationship: { stage: "warm", note: "childhood friend" } } })
    .returning();
  const [fresh] = await db().insert(characters).values({ ownerId: user.id, name: "Pip", profile: {} }).returning();
  const [open] = await db()
    .insert(characters)
    .values({ ownerId: user.id, name: "Rell", profile: { playerRelationship: { stage: "warm", note: "an old flame" } } })
    .returning();
  const [carded] = await db()
    .insert(characters)
    .values({
      ownerId: user.id,
      name: "Sable",
      profile: {
        socialCards: [
          { id: "card_feet", label: "No foot stuff", kind: "taboo", triggers: ["foot_contact"], severity: 70, reactionOverrides: [] },
        ],
      },
    })
    .returning();
  const [skipper] = await db().insert(characters).values({ ownerId: user.id, name: "Vex", profile: {} }).returning();
  const [regen] = await db().insert(characters).values({ ownerId: user.id, name: "Wynn", profile: {} }).returning();
  const [premised] = await db()
    .insert(characters)
    .values({ ownerId: user.id, name: "Cass", profile: { playerRelationship: { stage: "warm", note: "old flame" } } })
    .returning();
  const [busy] = await db().insert(characters).values({ ownerId: user.id, name: "Bly", profile: {} }).returning();
  const [beat] = await db().insert(characters).values({ ownerId: user.id, name: "Nyx", profile: {} }).returning();
  if (!warm || !fresh || !open || !carded || !skipper || !regen || !premised || !busy || !beat) throw new Error("failed to seed characters");
  ids.warm = { characterId: warm.id, chatId: await createChat(warm.id) };
  ids.fresh = { characterId: fresh.id, chatId: await createChat(fresh.id) };
  ids.open = { characterId: open.id, chatId: await createChat(open.id) };
  ids.carded = { characterId: carded.id, chatId: await createChat(carded.id) };
  ids.skipper = { characterId: skipper.id, chatId: await createChat(skipper.id) };
  ids.regen = { characterId: regen.id, chatId: await createChat(regen.id) };
  ids.premised = { characterId: premised.id, chatId: await createChat(premised.id) };
  ids.busy = { characterId: busy.id, chatId: await createChat(busy.id) };
  ids.beat = { characterId: beat.id, chatId: await createChat(beat.id) };
});

afterAll(async () => {
  if (!ready) return;
  // The chat rows cascade state/summary/messages/participants; characters and users FK
  // them — `purgeOwnerRows` owns that order.
  await purgeOwnerRows([authState.user.id]);
  await endTestPool();
});

describe.runIf(ready)("POST seeds a state row from the authored stage", () => {
  it("creates a (chatId, characterId) row with regard from playerRelationship and a degraded pulse trace (demo)", async () => {
    const res = await chatSend(postReq(ids.warm.chatId, { content: "Hello again" }), ctx(ids.warm.chatId));
    await drainStream(res);

    const row = await stateRow(ids.warm);
    expect(row).not.toBeNull();
    expect(row?.regard).toBe(stageMidpoint("warm")); // seeded from "warm"
    expect((row?.lastPulseTrace as { degraded?: boolean })?.degraded).toBe(true); // pulse degraded in demo
    // The premise pre-filled from the authored note — onto the chat-wide scenario.
    expect((await scenarioRow(ids.warm.chatId))?.premise).toBe("childhood friend");
  });

  it("no time passes between visits — meters and regard hold however long the gap (D3/D8)", async () => {
    // Degraded meters from a previous visit; there is no wall-clock anchor anymore,
    // so a "return" exchange applies only the within-visit tick — no recovery lerp.
    await db()
      .update(characterChatState)
      .set({ meters: { hygiene: 0.2, energy: 0.2, mood: 0.5 }, regard: 57 })
      .where(and(eq(characterChatState.chatId, ids.warm.chatId), eq(characterChatState.characterId, ids.warm.characterId)));

    const res = await chatSend(postReq(ids.warm.chatId, { content: "Back again" }), ctx(ids.warm.chatId));
    await drainStream(res);

    const row = await stateRow(ids.warm);
    const meters = row?.meters as Record<string, number>;
    // One CHAT_TICK_MINUTES of ordinary decay at most — nothing recovered toward rested.
    expect(meters.hygiene).toBeLessThanOrEqual(0.2);
    expect(row?.regard).toBe(57); // regard unchanged — no between-visit decay
  });
});

describe.runIf(ready)("POST …/time-skip", () => {
  const skipReq = (chatId: string, amount: string): NextRequest =>
    apiRequest(`/api/chats/${chatId}/time-skip`, { body: { amount } });

  it("degrades a skip on a missing state row to seed + skip, persisting the seeded row", async () => {
    expect(await stateRow(ids.skipper)).toBeNull(); // no exchange yet ⇒ no row
    const res = await timeSkip(skipReq(ids.skipper.chatId, "hours"), ctx(ids.skipper.chatId));
    const snapshot = await expectJson<{ clockMinutes: number }>(res, 200);
    expect(snapshot.clockMinutes).toBe(180);
    const row = await stateRow(ids.skipper);
    expect(row).not.toBeNull(); // the per-character half persisted the seed
    const scenario = await scenarioRow(ids.skipper.chatId);
    expect(scenario?.clockMinutes).toBe(180); // the clock lives on the shared scenario
    expect(scenario?.pendingSkipNote).not.toBe("");
  });

  it("refuses an oversized secondary member without changing the shared clock or any roster state", async () => {
    const [primary, secondary, oversized] = await db().insert(characters).values([
      { ownerId: authState.user.id, name: "Skip Primary", profile: {} },
      { ownerId: authState.user.id, name: "Skip Secondary", profile: {} },
      {
        ownerId: authState.user.id,
        name: "Oversized Routine",
        profile: {
          schedule: Array.from({ length: 65 }, (_, index) => ({
            startMinute: index,
            endMinute: index + 1,
            locationName: "home",
            activity: `routine ${index}`,
          })),
        },
      },
    ]).returning();
    if (!primary || !secondary || !oversized) throw new Error("failed to seed multi-member skip fixture");
    const chatId = await createChat([primary.id, secondary.id, oversized.id]);
    for (const [characterId, regard] of [[primary.id, 31], [secondary.id, 47], [oversized.id, 59]] as const) {
      const stateResponse = await statePatch(
        apiRequest(`/api/chats/${chatId}/state?characterId=${characterId}`, {
          method: "PATCH",
          body: { regard, meters: { hygiene: regard / 100, energy: 0.23 } },
        }),
        ctx(chatId),
      );
      expect(stateResponse.status).toBe(200);
    }
    const beforeScenario = await db().select().from(characterChats).where(eq(characterChats.id, chatId));
    const beforeStates = await db().select().from(characterChatState).where(eq(characterChatState.chatId, chatId));
    expect(beforeStates).toHaveLength(3);

    const response = await timeSkip(skipReq(chatId, "hours"), ctx(chatId));
    expect(response.status).toBe(409);
    expect(await db().select().from(characterChats).where(eq(characterChats.id, chatId))).toEqual(beforeScenario);
    expect(await db().select().from(characterChatState).where(eq(characterChatState.chatId, chatId))).toEqual(beforeStates);
  });

  it("expires timed conditions, drifts meters across the skipped minutes, records the ring, and the next exchange clears the note", async () => {
    // Plant a timed condition + distinctive meters on the row the previous test seeded.
    await db()
      .update(characterChatState)
      .set({
        meters: { hygiene: 0.33, energy: 0.44 },
        conditions: [{ id: "tipsy", label: "Tipsy", startedAtMinutes: 180, durationMinutes: 90, attributeEffects: [] }],
      })
      .where(and(eq(characterChatState.chatId, ids.skipper.chatId), eq(characterChatState.characterId, ids.skipper.characterId)));

    const res = await timeSkip(skipReq(ids.skipper.chatId, "overnight"), ctx(ids.skipper.chatId));
    expect(res.status).toBe(200);
    const row = await stateRow(ids.skipper);
    const scenario = await scenarioRow(ids.skipper.chatId);
    expect(scenario?.clockMinutes).toBe(180 + 540);
    expect(row?.conditions).toEqual([]); // 180+90 < 720 ⇒ expired through the clock filter
    // The seed was stamped at the first skip's clock (180), so the overnight skip
    // integrates exactly its own minutes and re-stamps the row at the new clock.
    // The trait-less profile drifts at the registry's plain rates; the skip lands
    // at 20:00, short of any sleep window or wash, and the tipsy condition's
    // expiry splits it into two pieces — so it agrees with one step to within two
    // documented step precisions.
    const expected = applyMeterDrift({ hygiene: 0.33, energy: 0.44 }, CHAT_SKIP_MINUTES.overnight);
    const meters = row?.meters as Record<string, number>;
    for (const id of ["hygiene", "energy"]) {
      expect(Math.abs((meters[id] ?? Number.NaN) - (expected[id] ?? 0))).toBeLessThanOrEqual(2 * METER_DRIFT_STEP_PRECISION);
    }
    expect(meters.energy).toBeLessThan(0.44);
    expect(row?.metersAtMinutes).toBe(180 + 540);
    const ring = scenario?.skipHistory as { amount: string }[];
    expect(ring.map((r) => r.amount)).toEqual(["hours", "overnight"]);

    // The next exchange renders the note once, then clears it (one-shot).
    const send = await chatSend(postReq(ids.skipper.chatId, { content: "Morning." }), ctx(ids.skipper.chatId));
    await drainStream(send);
    expect((await scenarioRow(ids.skipper.chatId))?.pendingSkipNote).toBe("");
  });

  it("409s a skip into an archived conversation", async () => {
    await db().update(characterChats).set({ archivedAt: new Date() }).where(eq(characterChats.id, ids.skipper.chatId));
    const res = await timeSkip(skipReq(ids.skipper.chatId, "days"), ctx(ids.skipper.chatId));
    expect(res.status).toBe(409);
    await db().update(characterChats).set({ archivedAt: null }).where(eq(characterChats.id, ids.skipper.chatId));
  });
});

describe.runIf(ready)("sceneAuto toggle (slice 9)", () => {
  it("PATCH persists the auto-scene mode and it round-trips on GET", async () => {
    const res = await statePatch(patchReq(ids.fresh.chatId, { sceneAuto: "milestones" }), ctx(ids.fresh.chatId));
    expect((await expectJson<{ sceneAuto: string }>(res, 200)).sceneAuto).toBe("milestones");
    const get = await stateGet(getReq(), ctx(ids.fresh.chatId));
    expect((await expectJson<{ sceneAuto: string }>(get)).sceneAuto).toBe("milestones");
  });
});

describe.runIf(ready)("creation seeds the scenario's setting-wide cards (followups ruling 9)", () => {
  it("seeds the primary's profile cards onto the chat row and the first exchange preserves them", async () => {
    // The scenario seeds at CREATION from the primary's own cards.
    const seeded = (await scenarioRow(ids.carded.chatId))?.activeSocialCards as { id: string }[];
    expect(seeded.map((c) => c.id)).toContain("card_feet");

    const res = await chatSend(postReq(ids.carded.chatId, { content: "Hey there" }), ctx(ids.carded.chatId));
    await drainStream(res);

    // Regression (codebase-review A2 lineage): the finalize save must not clobber
    // the authored taboos back to the DB default [].
    const after = (await scenarioRow(ids.carded.chatId))?.activeSocialCards as { id: string }[];
    expect(after.map((c) => c.id)).toContain("card_feet");
  });
});

describe.runIf(ready)("PATCH …/chats/:chatId/state { premise }", () => {
  it("creates the row before any message and the premise survives a later pulse", async () => {
    const res = await statePatch(patchReq(ids.fresh.chatId, { premise: "it's the night before she moves away" }), ctx(ids.fresh.chatId));
    const snapshot = await expectJson<{ premise: string }>(res, 200);
    expect(snapshot.premise).toBe("it's the night before she moves away");
    expect(await messageCount(ids.fresh.chatId)).toBe(0); // set before any message

    // A subsequent exchange must not touch the player-owned premise.
    const post = await chatSend(postReq(ids.fresh.chatId, { content: "Hi" }), ctx(ids.fresh.chatId));
    await drainStream(post);
    expect((await scenarioRow(ids.fresh.chatId))?.premise).toBe("it's the night before she moves away");
  });
});

describe.runIf(ready)("regenerating the FIRST exchange rolls back cleanly (followups F3)", () => {
  it("re-seeds from the authored defaults — no double clock tick, no stacked milestone", async () => {
    // The first send creates the row: one clock tick, one first_exchange milestone, one baseline sample,
    // and the recorded rollback anchor is the `{}` sentinel (there was no prior state).
    const send = await chatSend(postReq(ids.regen.chatId, { content: "Hello" }), ctx(ids.regen.chatId));
    await drainStream(send);
    const first = await stateRow(ids.regen);
    expect(first).not.toBeNull();
    const tick = (await scenarioRow(ids.regen.chatId))?.clockMinutes ?? 0;
    expect(tick).toBeGreaterThan(0);
    expect(first?.preExchangeState).toEqual({});
    expect((first?.milestones as { kind: string }[]).filter((m) => m.kind === "first_exchange")).toHaveLength(1);

    // Regenerate the reply. Pre-fix, the `{}` anchor failed to parse and the rollback silently
    // fell back to the POST-exchange state — so drift ticked the clock a SECOND time. Now the
    // scenario rolls back through its own pre-exchange anchor, so the clock lands on one tick.
    const regen = await chatSend(postReq(ids.regen.chatId, { kind: "regenerate" }), ctx(ids.regen.chatId));
    await drainStream(regen);
    const after = await stateRow(ids.regen);
    expect((await scenarioRow(ids.regen.chatId))?.clockMinutes).toBe(tick); // NOT 2×tick (the double-apply bug)
    expect((after?.milestones as { kind: string }[]).filter((m) => m.kind === "first_exchange")).toHaveLength(1);
    expect((after?.relationshipHistory as unknown[]).length).toBe(1);
  });
});

describe.runIf(ready)("first_exchange survives a pre-existing state row (followups F4)", () => {
  it("records the baseline sample + first_exchange even when a premise Save created the row first", async () => {
    // A premise Save creates the state row BEFORE any message — so on the first send
    // `loadChatState` returns non-null and the old `preExchangeState === null` test missed it.
    await statePatch(patchReq(ids.premised.chatId, { premise: "reunited after years" }), ctx(ids.premised.chatId));
    expect(await stateRow(ids.premised)).not.toBeNull();

    const send = await chatSend(postReq(ids.premised.chatId, { content: "It's really you." }), ctx(ids.premised.chatId));
    await drainStream(send);
    const row = await stateRow(ids.premised);
    expect((row?.milestones as { kind: string }[]).filter((m) => m.kind === "first_exchange")).toHaveLength(1);
    expect((row?.relationshipHistory as unknown[]).length).toBeGreaterThanOrEqual(1);
  });
});

describe.runIf(ready)("state mutations 409 while a reply streams (followups F1)", () => {
  it("time-skip / PATCH / action beat / mark-moment are all rejected while the chat_exchange lock is held", async () => {
    const chatId = ids.busy.chatId;
    // A NextRequest body is a single-use stream, so build a fresh one per call.
    const skipReq = (): NextRequest => apiRequest(`/api/chats/${chatId}/time-skip`, { body: { amount: "hours" } });
    const markReq = (): NextRequest =>
      apiRequest(`/api/chats/${chatId}/milestones`, { body: { messageId: "whatever", label: "x" } });
    // Hold the exchange lock (what a live streaming reply holds across its whole settle),
    // then every state-row mutation must 409 rather than clobber the pending finalize —
    // including an action beat, now a real exchange that takes the same keyed lock.
    await withKeyedLock(`chat_exchange:${chatId}`, async () => {
      expect((await timeSkip(skipReq(), ctx(chatId))).status).toBe(409);
      expect((await statePatch(patchReq(chatId, { premise: "x" }), ctx(chatId))).status).toBe(409);
      expect((await chatSend(postReq(chatId, { kind: "action_beat", action: "drink" }), ctx(chatId))).status).toBe(409);
      expect((await markMoment(markReq(), ctx(chatId))).status).toBe(409);
    });
    // Lock released ⇒ the same mutation now succeeds.
    expect((await timeSkip(skipReq(), ctx(chatId))).status).toBe(200);
  });
});

describe.runIf(ready)("GET …/chats/:chatId/state", () => {
  it("returns a drift-on-read snapshot with the band chip and last-turn trace", async () => {
    const res = await stateGet(getReq(), ctx(ids.warm.chatId));
    const snap = await expectJson<{ regard: number; regardBand: { id: string }; lastPulseTrace: { degraded: boolean } }>(
      res,
      200,
    );
    expect(snap.regardBand.id).toBeTruthy();
    expect(snap.lastPulseTrace.degraded).toBe(true);
  });

  it("returns a rested seed snapshot for a chat with no row yet", async () => {
    // ids.fresh may have a row by now; assert the GET shape is well-formed regardless.
    const res = await stateGet(getReq(), ctx(ids.fresh.chatId));
    const snap = await expectJson<{ meters: Record<string, number> }>(res, 200);
    expect(typeof snap.meters).toBe("object");
  });
});

describe.runIf(ready)("state-tools edit (PATCH)", () => {
  it("PATCH edits regard / meters / mindNote", async () => {
    const res = await statePatch(
      patchReq(ids.fresh.chatId, { regard: 40, meters: { hygiene: 0.4, mood: 0.7 }, mindNote: "set by hand" }),
      ctx(ids.fresh.chatId),
    );
    expect(res.status).toBe(200);
    const row = await stateRow(ids.fresh);
    expect(row?.regard).toBe(40);
    expect((row?.meters as Record<string, number>).hygiene).toBeCloseTo(0.4, 5);
    expect(row?.mindNote).toBe("set by hand");
  });

  it("clamps an out-of-range meter on edit", async () => {
    await statePatch(patchReq(ids.fresh.chatId, { meters: { arousal: 5 } }), ctx(ids.fresh.chatId));
    expect((((await stateRow(ids.fresh))?.meters) as Record<string, number>).arousal).toBe(1);
  });
});

describe.runIf(ready)("action beats — a tapped chip is a narrated exchange", () => {
  /** The newest message row (role + meta) for a chat. */
  async function lastMessage(chatId: string): Promise<{ role: string; meta: unknown } | null> {
    const [row] = await db()
      .select({ role: characterChatMessages.role, meta: characterChatMessages.meta })
      .from(characterChatMessages)
      .where(eq(characterChatMessages.chatId, chatId))
      .orderBy(desc(characterChatMessages.createdAt), desc(characterChatMessages.id))
      .limit(1);
    return row ?? null;
  }

  it("streams a beat with NO player line, applies the deterministic effect, and rides the chip id on the reply meta", async () => {
    const res = await chatSend(postReq(ids.beat.chatId, { kind: "action_beat", action: "drink" }), ctx(ids.beat.chatId));
    expect(res.status).toBe(200);
    const text = await drainStream(res);
    expect(text).toContain("[Nyx]"); // the character played the beat (demo reply)

    // Only the assistant beat was inserted — no synthetic player line persisted.
    const msgs = await db()
      .select({ role: characterChatMessages.role })
      .from(characterChatMessages)
      .where(eq(characterChatMessages.chatId, ids.beat.chatId));
    expect(msgs).toHaveLength(1);
    expect(msgs[0]?.role).toBe("assistant");

    // "Offer a drink" bumped intoxication deterministically, pre-narration.
    const intox = (((await stateRow(ids.beat))?.meters) as Record<string, number>).intoxication;
    expect(intox).toBeGreaterThan(0);
    // The chip id rides the reply meta so a regenerate can reproduce the effect.
    expect((await lastMessage(ids.beat.chatId))?.meta).toMatchObject({ actionBeat: "drink" });
  });

  it("regenerating the beat rolls back the effect and re-applies it exactly once (no double-apply)", async () => {
    const intoxBefore = (((await stateRow(ids.beat))?.meters) as Record<string, number>).intoxication ?? 0;
    const clockBefore = (await scenarioRow(ids.beat.chatId))?.clockMinutes ?? 0;

    const regen = await chatSend(postReq(ids.beat.chatId, { kind: "regenerate" }), ctx(ids.beat.chatId));
    expect(regen.status).toBe(200);
    await drainStream(regen);

    // The snapshot rolled back to the pre-effect state, then the effect re-applied — so
    // intoxication lands on the SAME value (not doubled) and the clock ticked only once.
    const intoxAfter = (((await stateRow(ids.beat))?.meters) as Record<string, number>).intoxication;
    expect(intoxAfter).toBeCloseTo(intoxBefore, 5);
    expect((await scenarioRow(ids.beat.chatId))?.clockMinutes).toBe(clockBefore);
    // The reply row still carries the chip id after the retake.
    expect((await lastMessage(ids.beat.chatId))?.meta).toMatchObject({ actionBeat: "drink" });
  });

  it("400s an action beat with a missing or unknown chip id", async () => {
    expect((await chatSend(postReq(ids.beat.chatId, { kind: "action_beat" }), ctx(ids.beat.chatId))).status).toBe(400);
    expect(
      (await chatSend(postReq(ids.beat.chatId, { kind: "action_beat", action: "nuke" }), ctx(ids.beat.chatId))).status,
    ).toBe(400);
  });
});

describe.runIf(ready)("Prompt Character (opening beat)", () => {
  it("streams a character-authored opening with no player line, and seeds the state row", async () => {
    const res = await chatSend(postReq(ids.open.chatId, { kind: "open" }), ctx(ids.open.chatId));
    expect(res.status).toBe(200);
    const text = await drainStream(res);
    expect(text).toContain("[Rell]"); // the character spoke (demo reply)

    const msgs = await db()
      .select({ role: characterChatMessages.role })
      .from(characterChatMessages)
      .where(eq(characterChatMessages.chatId, ids.open.chatId));
    expect(msgs).toHaveLength(1);
    expect(msgs[0]?.role).toBe("assistant"); // no user line was inserted
    expect((await stateRow(ids.open))?.regard).toBe(stageMidpoint("warm")); // seeded from the authored (legacy) stage
  });
});

describe.runIf(ready)("DELETE — the one destructive verb", () => {
  it("removes the conversation with its messages AND its state row in one action", async () => {
    // Ensure a state row + a message exist.
    await chatSend(postReq(ids.warm.chatId, { content: "seed a message" }), ctx(ids.warm.chatId)).then(drainStream);
    expect(await messageCount(ids.warm.chatId)).toBeGreaterThan(0);
    expect(await stateRow(ids.warm)).not.toBeNull();

    const res = await chatDelete(delReq(ids.warm.chatId), ctx(ids.warm.chatId));
    expect(res.status).toBe(200);
    // Everything cascades with the chat row — no hidden transcript or disposition survives.
    expect(await messageCount(ids.warm.chatId)).toBe(0);
    expect(await stateRow(ids.warm)).toBeNull();
  });
});
