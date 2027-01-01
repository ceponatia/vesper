import { and, eq } from "drizzle-orm";
import { z } from "zod";
import { newId } from "@/lib/ids";
import { parseOr } from "@/lib/parse";
import { simulationHash } from "@vesper/simulation-core/hash";
import { jsonError, jsonOk, readBody, withUser } from "@/server/api";
import { log } from "@/server/log";
import { db, simBranches, simCommandRequests } from "@/server/db";
import { CHAT_LOCK_LABEL_WORLD, hasActiveTimeJob, runDueTimeJobs, tryKeyedLock } from "@/server/engine";
import { chatBusyBounce, chatExchangeLockKey, requireSimChat } from "../sim-shared";
import { simCommandBodySchema as bodySchema } from "@/contracts/world/player-command";
import { resolveCommand } from "@/server/engine/sim-exchange/player-commands/dispatch";
import type { CommandContext } from "@/server/engine/sim-exchange/player-commands/context";
import { type CommandHttpResult, httpError } from "@/server/engine/sim-exchange/player-commands/responses";

type Params = { chatId: string };

/**
 * Typed player commands into the successor: move, end the scene, hand an item
 * over, start an activity. Every admission is the ordinary durable command under
 * the player principal; a refusal returns the PUBLIC face — code, public reason,
 * and legal alternatives — never a private cause.
 *
 * command-integrity A1: every command runs UNDER the shared per-chat
 * `chat_exchange` lock so a skip/travel/activity can't interleave with a live
 * reply or another command (contention bounces `chat_busy`, ruling A1-1), and
 * behind a `(chatId, requestId)` idempotency record so a retry replays the
 * recorded response verbatim — one drain, one beat, one outcome — instead of
 * advancing the world twice. Step commands and the world beat carry
 * deterministic ids derived from the client request key, so even a crash between
 * execute and the `completed` record dedupes on re-execution.
 */

// Capped well under `commandIdSchema`'s 256 so the composed per-step command id
// (`sim-command:<chat>:<request>:<step>`) can never overflow it; an over-long or
// whitespace-bearing token fails here and degrades to a server-minted id.
const requestIdSchema = z
  .string()
  .min(1)
  .max(128)
  .refine((value) => !/\s/u.test(value), "requestId cannot contain whitespace");

/** The branch's current story-clock (0 if the branch has vanished — the command fails downstream). */
async function readBranchStorySecond(branchId: string): Promise<number> {
  const [row] = await db()
    .select({ storySecond: simBranches.storySecond })
    .from(simBranches)
    .where(eq(simBranches.id, branchId))
    .limit(1);
  return row?.storySecond ?? 0;
}

/** Best-effort: mark a crashed request `failed` (diagnostic only — a retry re-executes regardless). */
async function markRequestFailed(chatId: string, requestId: string): Promise<void> {
  try {
    await db()
      .update(simCommandRequests)
      .set({ state: "failed" })
      .where(and(eq(simCommandRequests.chatId, chatId), eq(simCommandRequests.requestId, requestId)));
  } catch (error) {
    log.warn("engine.sim.command_request", "failed to record command failure state", {
      chatId,
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

/**
 * The idempotency shell, run under the chat_exchange lock so it is the
 * single writer for this chat: look up `(chatId, requestId)`; a completed hit with
 * a matching payload replays verbatim; a hit with a DIFFERENT payload is an
 * `idempotency_mismatch`; a miss records `started` then executes and records
 * `completed`; a crash-remnant `started`/`failed` re-executes idempotently.
 */
async function runIdempotent(ctx: Omit<CommandContext, "startedStorySecond">): Promise<CommandHttpResult> {
  const { sim, chatId, requestId, command } = ctx;
  const { requestId: omittedRequestId, ...payload } = command;
  void omittedRequestId;
  const payloadHash = simulationHash(payload);

  const [existing] = await db()
    .select({
      payloadHash: simCommandRequests.payloadHash,
      preClockStorySecond: simCommandRequests.preClockStorySecond,
      state: simCommandRequests.state,
      resultStatus: simCommandRequests.resultStatus,
      resultBody: simCommandRequests.resultBody,
    })
    .from(simCommandRequests)
    .where(and(eq(simCommandRequests.chatId, chatId), eq(simCommandRequests.requestId, requestId)))
    .limit(1);

  let startedStorySecond: number;
  if (existing) {
    // A reused requestId carrying a DIFFERENT action is a client bug — never
    // replay an unrelated response.
    if (existing.payloadHash !== payloadHash) {
      return httpError("idempotency_mismatch", "this request id was already used for a different command", 409);
    }
    // A recorded response replays verbatim: no second drain, no second beat.
    if (existing.state === "completed" && existing.resultStatus !== null) {
      return { status: existing.resultStatus, body: existing.resultBody };
    }
    // `started` / `failed` with a matching payload is a crash remnant (the in-process
    // lock is single-holder, so no live peer holds this record): re-execute against
    // the ANCHORED clock — the request-derived step ids + beat id + anchored target
    // make it idempotent.
    startedStorySecond = existing.preClockStorySecond ?? (await readBranchStorySecond(sim.branchId));
  } else {
    startedStorySecond = await readBranchStorySecond(sim.branchId);
    await db()
      .insert(simCommandRequests)
      .values({ chatId, requestId, kind: command.kind, payloadHash, preClockStorySecond: startedStorySecond, state: "started" })
      .onConflictDoNothing();
  }

  let result: CommandHttpResult;
  try {
    result = await resolveCommand({ ...ctx, startedStorySecond });
  } catch (error) {
    await markRequestFailed(chatId, requestId);
    throw error;
  }

  await db()
    .update(simCommandRequests)
    .set({
      state: "completed",
      resultStatus: result.status,
      resultBody: result.body,
      schemaTag: command.kind,
      completedAt: new Date(),
    })
    .where(and(eq(simCommandRequests.chatId, chatId), eq(simCommandRequests.requestId, requestId)));

  return result;
}

export const POST = withUser<Params>(async (user, req, ctx) => {
  const { chatId } = await ctx.params;
  const gate = await requireSimChat(chatId, user.id);
  if (!gate.ok) return gate.response;
  const { sim } = gate;
  // A5: while a durable time job is catching this branch's world up, turn every mutation
  // away — the in-process lock does not outlive the request that started the job, so the durable
  // job state IS the guard. Re-drive a crashed/backed-off job with a detached sweep on the way out.
  if (await hasActiveTimeJob(sim.branchId)) {
    void runDueTimeJobs(`guard-sweep-${newId()}`).catch(() => undefined);
    return jsonError("world_catching_up", "the world is still catching up on this chat; try again in a moment", 409);
  }
  const body = await readBody(req, bodySchema);
  if (!body.ok) return body.response;
  const command = body.value;
  // The stable idempotency token — degrade a missing / malformed one to a fresh
  // server id (no cross-request dedupe for that call) rather than fail the turn
  // (docs/resilience.md: degraded default over failed request). A supplied-but-
  // malformed token is a client bug worth a diagnostic; an absent one is normal.
  const requestId = parseOr(requestIdSchema, command.requestId, newId(), undefined, "sim-command.requestId");
  if (command.requestId !== undefined && command.requestId !== requestId) {
    log.warn("engine.sim.command_request", "malformed requestId; degraded to a server-minted id", { chatId });
  }

  // A1-2: serialize per chat under the SAME lock the reply lanes hold;
  // a miss bounces `chat_busy` (A1-1), phrased by the current holder.
  const held = tryKeyedLock(
    chatExchangeLockKey(chatId),
    () => runIdempotent({ sim, chatId, userId: user.id, command, requestId }),
    CHAT_LOCK_LABEL_WORLD,
  );
  if (held === null) return chatBusyBounce(chatId);
  const result = await held;
  return jsonOk(result.body, result.status);
});
