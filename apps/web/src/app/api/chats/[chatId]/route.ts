import type { NextRequest } from "next/server";
import { and, desc, eq, lt, or, sql, type SQL } from "drizzle-orm";
import { z } from "zod";
import {
  chatActionIdSchema,
  chatCapabilitiesForLane,
  chatReplyFailureSchema,
  characterProfileSchema,
  emptyCharacterProfile,
  garmentActorForCharacter,
} from "@/contracts";
import { isActivityAdult } from "@/contracts/world/life-stage";
import { resolveChatModelId } from "@/lib/narrative-models";
import { parseOr } from "@/lib/parse";
import {
  backpressureRejection,
  dailyBudgetRejection,
  drainingStreamResponse,
  jsonError,
  jsonOk,
  MESSAGE_CONTENT_MAX,
  pacedTextReveal,
  readBody,
  userRateLimitRejection,
  withOwnedChat,
} from "@/server/api";
import { characterChats, characterChatMessages, characterChatState, db } from "@/server/db";
import {
  CHAT_LOCK_LABEL_REPLY,
  chatExchangeLockKey,
  deleteChat,
  isSimRoutedAuthority,
  loadChatScenario,
  readChatActivityView,
  readChatEngineAuthority,
  readSimChatOutfit,
  readSimChatPresence,
  resolveChatWardrobe,
  runShadowChatExchange,
  runSimChatExchange,
  submitChatMessage,
  tryKeyedLock,
} from "@/server/engine";
import { loadOwnedChat } from "../owned";
import { decideSimOperation } from "./sim-routing";
import { queueChatScene } from "./scene/queue";

type Params = { chatId: string };

/**
 * One conversation (docs/character-chat/pipeline.md): GET reads the transcript; POST runs
 * one exchange through the engine pipeline (`submitChatMessage`) and streams the
 * reply as plain text (the reply persists server-side when the stream settles,
 * even after a client disconnect); PATCH renames / archives / restores; DELETE is
 * the one destructive verb (`deleteChat` — archive is the everyday action).
 */

/**
 * Transcript page size. The GET returns the newest page by default;
 * `?before=<messageId>` keysets older pages so a long-running chat never loses
 * its own beginning. Ordering is the composite `(createdAt, id)` — a total
 * order, so paging is stable even across same-ms inserts.
 */
const CHAT_PAGE_SIZE = 100;

const sendBodySchema = z
  .object({
    /**
     * Exchange kind: a normal player turn, the opening beat ("Prompt
     * character"), a "go on" continue beat, a tapped "action_beat" chip,
     * "another take" on the last reply, or an atomic "rerun" of a player line
     * (data-loss-rerun fix).
     */
    kind: z.enum(["send", "open", "continue", "action_beat", "regenerate", "rerun"]).default("send"),
    content: z.string().trim().max(MESSAGE_CONTENT_MAX).optional(),
    /**
     * Composer register — send only: "narrator" marks the line as story
     * narration authored by the player as storyteller (supporting-cast dialogue,
     * offscreen developments), never their own POV. Persisted on the line's
     * meta; the prompt suspends the perception partition for it and the reaction
     * pulse skips (no player act).
     */
    inputMode: z.enum(["player", "narrator"]).default("player"),
    /** Optional narrator-model override (a curated NARRATIVE_MODELS id). */
    model: z.string().trim().min(1).max(120).optional(),
    /** "Has something to say" opener cue — only read for kind "continue". */
    cue: z.string().trim().max(200).optional(),
    /** Reopen-opener initiative — only read for kind "continue". */
    initiative: z.boolean().optional(),
    /** Tapped action-chip id — required for kind "action_beat". */
    action: chatActionIdSchema.optional(),
    /** Target user-message id — required for kind "rerun" (the line to re-send from). */
    messageId: z.string().trim().min(1).max(120).optional(),
    /**
     * Player-attached photo ids for a send — uploaded first via POST
     * …/attachments; validated + claimed against this chat's ready `chat_upload`
     * rows in the pipeline (foreign/unknown ids are dropped).
     */
    attachmentIds: z.array(z.string().trim().min(1).max(120)).max(4).optional(),
  })
  // A photo-only send is legitimate — showing something IS the message; text is
  // required only when nothing is attached.
  .refine((b) => b.kind !== "send" || (b.content?.length ?? 0) >= 1 || (b.attachmentIds?.length ?? 0) >= 1, {
    message: "content or attachments are required for a send",
    path: ["content"],
  })
  .refine((b) => b.kind !== "rerun" || (b.messageId?.length ?? 0) >= 1, {
    message: "messageId is required for a rerun",
    path: ["messageId"],
  })
  .refine((b) => b.kind !== "action_beat" || b.action !== undefined, {
    message: "action is required for an action beat",
    path: ["action"],
  });

const patchBodySchema = z
  .object({
    title: z.string().trim().max(120).optional(),
    archived: z.boolean().optional(),
    /**
     * "Has something to say" seen-cursor: true stamps milestones_seen_at
     * = now. Sent once per conversation OPEN (mount) — deliberately not folded into
     * the transcript GET, which refetches after every exchange and would mark each
     * milestone seen the instant it lands.
     */
    seen: z.boolean().optional(),
  })
  .refine((b) => b.title !== undefined || b.archived !== undefined || b.seen !== undefined, {
    message: "nothing to update",
  });

/**
 * GET /api/chats/:chatId — the newest transcript page, oldest first, plus
 * `hasMore`/`nextBefore` for the "Load earlier" affordance
 * (docs/streaming-api.md §Pagination).
 */
export const GET = withOwnedChat<Params, NonNullable<Awaited<ReturnType<typeof loadOwnedChat>>>>(
  (user, params) => loadOwnedChat(params.chatId, user.id),
  async (_user, owned, req: NextRequest) => {
  const chatId = owned.chat.id;

  // Keyset cursor: the id of the oldest already-loaded message; pages are the
  // rows strictly before it in (createdAt, id) order.
  const beforeId = req.nextUrl.searchParams.get("before");
  let beforeFilter: SQL | undefined;
  if (beforeId !== null) {
    const [cursor] = await db()
      .select({ id: characterChatMessages.id, createdAt: characterChatMessages.createdAt })
      .from(characterChatMessages)
      .where(and(eq(characterChatMessages.chatId, chatId), eq(characterChatMessages.id, beforeId)));
    if (!cursor) return jsonError("invalid_query", "before must be a message id in this chat", 400);
    beforeFilter = or(
      lt(characterChatMessages.createdAt, cursor.createdAt),
      and(eq(characterChatMessages.createdAt, cursor.createdAt), lt(characterChatMessages.id, cursor.id)),
    );
  }

  // Newest-first slice (so the cap keeps the page nearest the cursor), reversed
  // to display order. One extra row probes hasMore without a count query.
  const rows = await db()
    .select({
      id: characterChatMessages.id,
      role: characterChatMessages.role,
      speakerCharacterId: sql<string | null>`coalesce(${characterChatMessages.speakerWorldActorId}, ${characterChatMessages.speakerCharacterId})`,
      content: characterChatMessages.content,
      takes: characterChatMessages.takes,
      // Never serialize either participant's private activity history, even if malformed.
      meta: sql<unknown>`case when jsonb_typeof(${characterChatMessages.meta}) = 'object'
        then ${characterChatMessages.meta} - 'intimate' - 'contextual' else '{}'::jsonb end`,
      createdAt: characterChatMessages.createdAt,
    })
    .from(characterChatMessages)
    .where(and(eq(characterChatMessages.chatId, chatId), beforeFilter))
    .orderBy(desc(characterChatMessages.createdAt), desc(characterChatMessages.id))
    .limit(CHAT_PAGE_SIZE + 1);

  const hasMore = rows.length > CHAT_PAGE_SIZE;
  const page = rows.slice(0, CHAT_PAGE_SIZE);

  // Roster presence + current outfit, for the roster's outfit chip: one read
  // over the chat's state rows; a member with no row yet is simply present (the
  // seed default) in whatever they wear.
  const stateRows = await db()
    .select({
      characterId: characterChatState.characterId,
      presence: characterChatState.presence,
      wornItemIds: characterChatState.wornItemIds,
      wardrobeKnown: characterChatState.wardrobeKnown,
    })
    .from(characterChatState)
    .where(eq(characterChatState.chatId, chatId));
  const stateBy = new Map(stateRows.map((r) => [r.characterId, r]));
  // Reuse the same active wardrobe and presentation as the sheet and prompts.
  const scenario = await loadChatScenario(chatId);
  const outfitLabels = new Map<string, string>(
    await Promise.all(
      owned.roster.map(async (m): Promise<[string, string]> => {
        const row = stateBy.get(m.characterId);
        if (!row) return [m.characterId, ""];
        const profile = parseOr(characterProfileSchema, m.character.profile ?? {}, emptyCharacterProfile(), undefined, "characters.profile");
        const wardrobe = await resolveChatWardrobe(
          {
            wornItemIds: z.array(z.string()).catch([]).parse(row.wornItemIds),
            wardrobeKnown: row.wardrobeKnown,
            ...(scenario ? { garments: scenario.garments, garmentActorId: garmentActorForCharacter(m.characterId) } : {}),
          },
          owned.chat.ownerId,
          profile,
        );
        return [m.characterId, wardrobe.garments];
      }),
    ),
  );

  // Routing parity: the client hides the attachment + action-chip affordances
  // for a sim-routed chat (they have no successor semantics yet and the POST
  // refuses them). One authority read.
  const simRouted = isSimRoutedAuthority(await readChatEngineAuthority(chatId));

  const activity = !beforeId && !simRouted && !owned.chat.hasAuthoredScenario && !owned.chat.archivedAt &&
    owned.roster.length === 1 && stateBy.get(owned.character.id)?.presence !== "away" &&
    !scenario?.supportingCast.length && isActivityAdult(characterProfileSchema.safeParse(owned.character.profile).data)
    ? await readChatActivityView(chatId, owned.chat.ownerId, owned.character.id)
    : undefined;

  return jsonOk({
    messages: page.reverse(),
    hasMore,
    // The cursor for the NEXT older page: the oldest message returned here.
    nextBefore: hasMore ? (page[0]?.id ?? null) : null,
    chat: {
      id: owned.chat.id,
      title: owned.chat.title,
      archivedAt: owned.chat.archivedAt,
      // True when the successor engine owns this chat's turns.
      simRouted,
      ...(owned.chat.hasAuthoredScenario && !simRouted ? { hasAuthoredScenario: true } : {}),
      // Versioned operation contract: clients must not infer supported controls
      // from `simRouted` because each operation can graduate independently.
      capabilities: chatCapabilitiesForLane(simRouted),
      ...(activity ? { activity } : {}),
      // Why the last exchange produced no reply (null when it replied) — the client's
      // post-exchange refetch turns this into the cause-specific failure popup.
      lastReplyFailure: parseOr(
        chatReplyFailureSchema.nullable(),
        owned.chat.lastReplyFailure ?? null,
        null,
        undefined,
        "character_chats.last_reply_failure",
      ),
    },
    character: {
      id: owned.character.id,
      name: owned.character.name,
      // The conversation page renders the portrait/scene panel and the narrator-model
      // menu from this envelope — one GET settles the whole screen.
      avatarImageId: owned.character.avatarImageId,
      chatModel: owned.character.chatModel,
    },
    // The full roster, sort-ordered (first = primary) — the roster panel's data.
    // For a sim-routed chat the PRIMARY's presence and outfit are the mirror
    // world's truth (loci + worn items), never legacy state.
    roster: await (async () => {
      const [simPresence, simOutfit] = await Promise.all([readSimChatPresence(chatId), readSimChatOutfit(chatId)]);
      return owned.roster.map((m) => ({
        characterId: m.characterId,
        name: m.character.name,
        avatarImageId: m.character.avatarImageId,
        sort: m.sort,
        presence:
          simPresence !== null && m.sort === 0
            ? simPresence.present
              ? ("present" as const)
              : ("away" as const)
            : (stateBy.get(m.characterId)?.presence ?? "present"),
        outfit:
          simRouted && m.sort === 0 ? simOutfit ?? "" : outfitLabels.get(m.characterId) ?? "",
      }));
    })(),
  });
});

/** POST /api/chats/:chatId — submit one exchange and stream the reply as plain text. */
export const POST = withOwnedChat<Params, NonNullable<Awaited<ReturnType<typeof loadOwnedChat>>>>(
  (user, params) => loadOwnedChat(params.chatId, user.id),
  async (user, owned, req: NextRequest, ctx) => {
    const { chatId } = await ctx.params;
    const body = await readBody(req, sendBodySchema);
    if (!body.ok) return body.response;

    if (owned.chat.archivedAt) return jsonError("chat_archived", "this conversation is archived; restore it to continue", 409);

    // Re-running a turn the caller already has is the cheapest thing to spam and
    // costs a full narrator call each time, so it carries its own tighter window
    // on top of the route-wide `chat` one.
    if (body.value.kind === "regenerate" || body.value.kind === "rerun") {
      const throttled = userRateLimitRejection("regenerate", user.id, req);
      if (throttled) return throttled;
    }

    const shed = await backpressureRejection("text", user, req);
    if (shed) return shed;

    const overBudget = await dailyBudgetRejection("provider_text_day", user, req);
    if (overBudget) return overBudget;

    // Routing parity: authority is resolved ONCE, before kind dispatch. On a
    // sim-routed chat EVERY operation has successor semantics or is refused —
    // the legacy pipeline below is unreachable for it. `send` drives a turn;
    // continue/open run an utterance-free turn (time advances).
    // Retakes/reruns, attachments, and legacy action chips are refused until the
    // capability manifest can advertise honest successor semantics for them.
    const chatAuthorityState = await readChatEngineAuthority(chatId);
    const simRouted = isSimRoutedAuthority(chatAuthorityState);
    if (simRouted) {
      const decision = decideSimOperation({
        kind: body.value.kind,
        hasAttachments: (body.value.attachmentIds?.length ?? 0) > 0,
        hasAction: body.value.action !== undefined,
      });
      if (decision.action === "refuse") {
        return jsonError(decision.code, decision.message, 409);
      }
      const mode = decision.mode;
      const message = (body.value.content ?? "").trim();

      let releaseSimLock!: () => void;
      const simLockGate = new Promise<void>((resolve) => {
        releaseSimLock = resolve;
      });
      // The same per-chat exchange lock the legacy pipeline takes — one reply
      // in flight per conversation regardless of lane or kind.
      const simLock = tryKeyedLock(chatExchangeLockKey(chatId), () => simLockGate, CHAT_LOCK_LABEL_REPLY);
      if (simLock === null) {
        return jsonError("chat_busy", "a reply is still streaming for this chat; wait for it to finish", 409);
      }
      // The successor turn can spend 30–60s resolving world state, recalling,
      // generating, and auditing before prose is safe to show. Send a first byte
      // immediately and an invisible zero-width-space heartbeat every 8s so
      // fly-proxy keeps the response alive. Once the full narrator result passes
      // the presentation audit, reveal that APPROVED prose in lightly paced
      // chunks instead of dropping it into the UI as one blob. Raw provider
      // tokens stay hidden: an attempt may still be rejected and retried before
      // presentation.
      const encoder = new TextEncoder();
      let clientOpen = true;
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          const send = (text: string): void => {
            if (!clientOpen) return;
            try {
              controller.enqueue(encoder.encode(text));
            } catch {
              // A disconnected client is only a display failure. Keep the world
              // turn running so its audited reply still persists server-side.
              clientOpen = false;
            }
          };
          send("\u200B");
          const heartbeat = setInterval(() => send("\u200B"), 8_000);
          void (async () => {
            try {
              const sim = await runSimChatExchange({
                chatId,
                userId: user.id,
                speakerCharacterId: owned.character.id,
                speakerName: owned.character.name,
                mode,
                message,
                inputMode: body.value.inputMode,
              });
              if (sim.ok) {
                for await (const delta of pacedTextReveal(sim.prose)) {
                  if (!clientOpen) break;
                  send(delta);
                }
              } else {
                await db()
                  .update(characterChats)
                  .set({
                    lastReplyFailure: {
                      code: "unknown",
                      detail: `successor turn: ${sim.message}`,
                      model: "",
                      at: new Date().toISOString(),
                    },
                  })
                  .where(and(eq(characterChats.id, chatId), eq(characterChats.ownerId, user.id)));
              }
            } catch (err) {
              await db()
                .update(characterChats)
                .set({
                  lastReplyFailure: {
                    code: "unknown",
                    detail: `successor turn crashed: ${err instanceof Error ? err.message : String(err)}`,
                    model: "",
                    at: new Date().toISOString(),
                  },
                })
                .where(and(eq(characterChats.id, chatId), eq(characterChats.ownerId, user.id)))
                .catch(() => undefined);
            } finally {
              clearInterval(heartbeat);
              releaseSimLock();
              if (clientOpen) {
                try {
                  controller.close();
                } catch {
                  // already closed by a client disconnect
                }
              }
            }
          })();
        },
        cancel() {
          // The exchange owns persistence, not the socket; runSimChatExchange
          // continues and the reply reconciles from the transcript on reload.
          clientOpen = false;
        },
      });
      return new Response(stream, {
        headers: {
          "content-type": "text/plain; charset=utf-8",
          "cache-control": "no-cache, no-transform",
          "x-accel-buffering": "no",
        },
      });
    }

    // Legacy pipeline (unreachable for sim-routed chats — the fork above returns).
    const result = await submitChatMessage({
      chatId,
      memoryGroupId: owned.participant.memoryGroupId,
      // The chat's engine authority (#637), already read above for routing —
      // carried onto the exchange trace's header, never used for routing here
      // (a sim-routed authority already forked above and never reaches this call).
      authority: chatAuthorityState?.authority,
      character: { id: owned.character.id, name: owned.character.name, profile: owned.character.profile },
      // The full roster: length 1 keeps the 1-on-1 path byte-identical; more
      // flips the pipeline to the ensemble frame.
      roster: owned.roster.map((m) => ({
        characterId: m.characterId,
        memoryGroupId: m.memoryGroupId,
        name: m.character.name,
        profile: m.character.profile,
      })),
      kind: body.value.kind,
      content: body.value.content,
      inputMode: body.value.inputMode,
      // The rerun target (kind "rerun"): the player line to re-send from. The pipeline
      // snips only its successors and reuses the line itself — nothing is deleted here.
      targetMessageId: body.value.messageId,
      // Player-attached photos — send only.
      attachmentIds: body.value.attachmentIds,
      // A headless POST without a model must agree with the UI: default to
      // the character's own narrator pick, not MODEL_DEFAULTS.narrative.
      model: body.value.model ?? resolveChatModelId(owned.character.chatModel),
      cue: body.value.cue,
      initiative: body.value.initiative,
      // Tapped action chip — the engine builds its register-aware cue and
      // applies the paired deterministic effect pre-narration.
      action: body.value.action,
      // "Auto at big moments": the engine signals, this route queues — a scene
      // render anchored to the exchange's reply, deduped against live renders.
      // `jobs.scene_enqueue` (#637) records the returned job id once the queue
      // settles, then flushes — fire-and-forget, same as the queue call itself.
      onBigMoment: ({ assistantMessageId, exchangeTrace }) => {
        void queueChatScene({
          userId: user.id,
          chatId,
          character: owned.character,
          roster: owned.roster.map((member) => member.character),
          anchorMessageId: assistantMessageId,
        }).then((jobId) => {
          exchangeTrace.record({
            stage: "jobs.scene_enqueue",
            phase: "post_turn",
            status: jobId ? "success" : "skipped",
            // `null` conflates three causes this call site cannot tell apart:
            // a dedupe against a live job, the concurrency cap, or a caught
            // queue failure — "not_enqueued" is the honest, non-specific code
            // rather than guessing which one actually happened.
            ...(jobId === null ? { reason: "not_enqueued" } : { refs: { jobId } }),
          });
          exchangeTrace.flush();
        });
      },
      // The reply sent a selfie: queue the subject's-own-camera render anchored
      // to it — same dedupe, always the identity-locked route. The engine names
      // the SENDER: in a group the addressed member sends it, so the render uses
      // their identity, not always the primary's.
      onSelfie: ({ assistantMessageId, characterId: senderId, exchangeTrace }) => {
        const sender = owned.roster.find((m) => m.characterId === senderId)?.character ?? owned.character;
        void queueChatScene({
          userId: user.id,
          chatId,
          character: sender,
          // Drawn as the sender; the roster's first member (the primary) owns the filing (#436).
          roster: owned.roster.map((member) => member.character),
          anchorMessageId: assistantMessageId,
          flavor: "selfie",
        }).then((jobId) => {
          exchangeTrace.record({
            stage: "jobs.scene_enqueue",
            phase: "post_turn",
            status: jobId ? "success" : "skipped",
            // `null` conflates three causes this call site cannot tell apart:
            // a dedupe against a live job, the concurrency cap, or a caught
            // queue failure — "not_enqueued" is the honest, non-specific code
            // rather than guessing which one actually happened.
            ...(jobId === null ? { reason: "not_enqueued" } : { refs: { jobId } }),
          });
          exchangeTrace.flush();
        });
      },
      // Shadow comparison: after a plain send settles on a `successor_shadow`
      // chat, the comparison leg runs detached — the runner re-reads authority
      // and no-ops for every other lane, so this stays one cheap read per
      // settled exchange. `exchangeTrace` (#637) rides through so slice C's
      // shadow leg can record `post_turn.shadow` on this same exchange's trace.
      onSettled: ({ assistantMessageId, content, exchangeTrace }) => {
        if (body.value.kind !== "send" || content.length === 0) return;
        void runShadowChatExchange({ chatId, userId: user.id, assistantMessageId, content, exchangeTrace });
      },
    });
    if (!result.ok) return jsonError(result.code, result.message, result.code === "chat_busy" ? 409 : 400);

    return drainingStreamResponse({
      gen: result.stream,
      encode: (delta) => delta,
      headers: {
        "content-type": "text/plain; charset=utf-8",
        "cache-control": "no-cache, no-transform",
        "x-accel-buffering": "no",
      },
    });
  },
  { limit: "chat" },
);

/** PATCH /api/chats/:chatId — rename, archive, or restore. */
export const PATCH = withOwnedChat<Params, NonNullable<Awaited<ReturnType<typeof loadOwnedChat>>>>(
  (user, params) => loadOwnedChat(params.chatId, user.id),
  async (user, owned, req: NextRequest) => {
  const chatId = owned.chat.id;
  const body = await readBody(req, patchBodySchema);
  if (!body.ok) return body.response;

  await db()
    .update(characterChats)
    .set({
      ...(body.value.title !== undefined ? { title: body.value.title } : {}),
      ...(body.value.archived !== undefined ? { archivedAt: body.value.archived ? new Date() : null } : {}),
      ...(body.value.seen ? { milestonesSeenAt: new Date() } : {}),
    })
    .where(and(eq(characterChats.id, chatId), eq(characterChats.ownerId, user.id)));
  return jsonOk({ id: chatId });
});

/** DELETE /api/chats/:chatId — hard delete (see engine `deleteChat`). */
export const DELETE = withOwnedChat<Params, NonNullable<Awaited<ReturnType<typeof loadOwnedChat>>>>(
  (user, params) => loadOwnedChat(params.chatId, user.id),
  async (user, owned) => {
  await deleteChat(owned.chat.id, user.id);
  return jsonOk({ deleted: true });
});
