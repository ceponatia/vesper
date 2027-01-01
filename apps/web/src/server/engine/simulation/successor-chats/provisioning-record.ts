import { and, eq, inArray, ne } from "drizzle-orm";
import { PROVISIONING_STALE_AFTER_DELETE } from "@vesper/simulation-core/provisioning";
import { provisioningError, type ProvisioningResult } from "./result";
import {
  characterChats,
  db,
  simBranches,
  simProvisioningPendingStates,
  simProvisioningRequests,
} from "@/server/db";
import { log } from "@/server/log";
import { deleteSimWorldGraph } from "../world-lifecycle";

export type ProvisioningState = (typeof simProvisioningRequests.$inferSelect)["state"];

export interface ProvisioningRecord {
  state: ProvisioningState;
  payloadHash: string;
  worldId: string | null;
  branchId: string | null;
  chatId: string | null;
  response: unknown;
  httpStatus: number | null;
  /** Operator-facing failure reason; {@link PROVISIONING_STALE_AFTER_DELETE} is read as state. */
  error: string | null;
}

/**
 * What the compensating cleanup must undo if a later step fails. Tracked as the
 * flow goes rather than re-read at the end, so cleanup works even when the
 * failure is a thrown exception mid-step.
 */
export interface ProvisionedSoFar {
  worldId: string | null;
  chatId: string | null;
}

/**
 * Undo a failed provision (ruling E20-3). The chat row goes first (its
 * `sim_branch_id` FK is `set null`, so order only affects tidiness), then the
 * world graph — which also frees the DERIVED ids, so the same key can be
 * retried from scratch rather than colliding with its own wreckage.
 *
 * Never throws: a cleanup that fails leaves an orphan for the slice-2 sweeper,
 * and the caller still owes the player one honest error
 * (docs/resilience.md — diagnostics over exceptions).
 */
export async function cleanupPartialProvision(built: ProvisionedSoFar, ownerId: string, requestId: string): Promise<void> {
  try {
    if (built.chatId !== null) {
      await db()
        .delete(characterChats)
        .where(and(eq(characterChats.id, built.chatId), eq(characterChats.ownerId, ownerId)));
    }
    if (built.worldId !== null) await deleteSimWorldGraph(built.worldId);
  } catch (error) {
    log.warn("engine.sim.provisioning", "compensating cleanup failed; the orphan sweeper is the backstop", {
      code: "provisioning.cleanup_failed",
      ownerId,
      requestId,
      worldId: built.worldId,
      chatId: built.chatId,
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

/** Advance the durable record; a patch is only ever applied to this owner's own key. */
export async function updateRecord(
  ownerId: string,
  requestId: string,
  patch: Partial<typeof simProvisioningRequests.$inferInsert>,
): Promise<void> {
  await db()
    .update(simProvisioningRequests)
    .set(patch)
    .where(and(eq(simProvisioningRequests.ownerId, ownerId), eq(simProvisioningRequests.requestId, requestId)));
}

/** A `ready` record re-read together with proof its world is still there. */
export interface LiveReadyRecord {
  worldId: string | null;
  branchId: string | null;
  chatId: string | null;
  response: unknown;
  httpStatus: number | null;
}

/**
 * Re-read this key's `ready` record and its whole world graph in ONE statement,
 * and hand back the replay material only if both are still there (#197).
 *
 * A `ready` record stores the ids it built, but nothing in the schema keeps
 * those ids honest: `worldId` / `branchId` / `chatId` are SOFT pointers on
 * purpose, so a failed provision's audit row survives the cleanup that deleted
 * the graph it names (#283 — no cascade FK here). That same softness means a
 * later chat delete leaves a `ready` record pointing at three tombstones, and
 * replaying its stored 201 would hand the client ids for resources that are
 * gone.
 *
 * ONE statement, not a check followed by a read (Codex review, PR #437): a
 * same-key POST can overlap a chat DELETE, and a separate liveness query could
 * pass in the instant before the delete commits — leaving the request to replay
 * a response it had already loaded, tombstone ids and all. `deleteChat` removes
 * the chat, removes the world and retires the record in ONE transaction, so a
 * single statement sees either all of that or none of it, and the row it
 * returns is the row it validated. Extending the in-process
 * `successor_provision:<ownerId>` lock into the chat lane would not do this: it
 * would couple the two lanes and still not hold across a second instance.
 *
 * The joins carry the whole check: the record's `chat_id` must name a chat this
 * owner still owns, that chat must still be routed at the record's `branch_id`,
 * and that branch must still hang off the record's `world_id`. Branch existence
 * implies the world exists (`sim_branches` cascades from `sim_worlds`), and the
 * `world_id` equality is what catches a re-pointed chat rather than a deleted
 * one. A null id joins to nothing, so a record that never recorded one fails by
 * construction.
 */
export async function readLiveReadyRecord(ownerId: string, requestId: string): Promise<LiveReadyRecord | undefined> {
  const [live] = await db()
    .select({
      worldId: simProvisioningRequests.worldId,
      branchId: simProvisioningRequests.branchId,
      chatId: simProvisioningRequests.chatId,
      response: simProvisioningRequests.response,
      httpStatus: simProvisioningRequests.httpStatus,
    })
    .from(simProvisioningRequests)
    .innerJoin(
      characterChats,
      and(
        eq(characterChats.id, simProvisioningRequests.chatId),
        eq(characterChats.ownerId, simProvisioningRequests.ownerId),
        eq(characterChats.simBranchId, simProvisioningRequests.branchId),
      ),
    )
    .innerJoin(
      simBranches,
      and(
        eq(simBranches.id, simProvisioningRequests.branchId),
        eq(simBranches.worldId, simProvisioningRequests.worldId),
      ),
    )
    .where(
      and(
        eq(simProvisioningRequests.ownerId, ownerId),
        eq(simProvisioningRequests.requestId, requestId),
        eq(simProvisioningRequests.state, "ready"),
      ),
    )
    .limit(1);
  return live;
}

/**
 * Retire a record whose world is gone, and answer honestly (#197).
 *
 * Deliberately NOT a rebuild in this request. The caller asked to finish a
 * world they have since deleted; silently minting a second one under the same
 * key would be a surprise, and the delete is the more recent intent. So the
 * record is written into the ordinary `failed` shape — the one the failure path
 * already writes, ids and recorded response nulled — with
 * {@link PROVISIONING_STALE_AFTER_DELETE} left in `error` so the ledger says
 * why, and the caller gets a typed refusal.
 *
 * A further POST with the SAME key then takes the ordinary failed → retry path
 * and builds a fresh world from scratch: the record's derived ids are free
 * again precisely because the world graph died with the chat. That is the
 * "existing failed/retry behavior" recovery path, reached in one extra tap
 * rather than by guessing on the player's behalf. Nulling `chatId` here is also
 * what makes the refusal happen ONCE — see the stale-marked branch in
 * `runProvisioning`.
 *
 * The UPDATE is idempotent and unconditional on the current state, so it is
 * equally correct when a concurrent `deleteChat` has already retired the row: it
 * rewrites the same failed/stale shape, minus the ids that delete kept, and the
 * caller still gets the one honest answer it owes.
 */
export async function retireStaleRecord(ownerId: string, requestId: string, record: ProvisioningRecord): Promise<ProvisioningResult> {
  await updateRecord(ownerId, requestId, {
    state: "failed",
    worldId: null,
    branchId: null,
    chatId: null,
    response: null,
    httpStatus: null,
    error: PROVISIONING_STALE_AFTER_DELETE,
    completedAt: new Date(),
  });
  log.warn("engine.sim.provisioning", "a provisioning record named a world that no longer exists; retiring it", {
    code: "provisioning.replay_stale",
    ownerId,
    requestId,
    worldId: record.worldId,
    branchId: record.branchId,
    chatId: record.chatId,
  });
  return provisioningError("provision_stale", "that world was deleted; create a new one", 409);
}

/**
 * The honest quota (ruling E20-3's sibling). Counts what is REAL:
 * chats the successor engine actually owns (`successor_narrative_view` — the
 * old internal `ne("legacy_chat")` expression also counted `successor_shadow`
 * chats, which `requireSimChat` rejects as unplayable), plus this owner's other
 * in-flight provisioning records (an in-flight world is a world; a `failed`
 * one has had its graph cleaned up and holds nothing).
 *
 * A record whose chat is already counted is not counted twice — that is only
 * reachable in the one-statement window between the authority flip and the
 * `ready` write, but it should not silently cost the owner a slot.
 *
 * `successor_authoritative` is deliberately absent: nothing sets it yet, and the
 * front door only ever mints `successor_narrative_view`. Whatever promotes a
 * chat to it owns adding it here.
 *
 * Race-free by construction: provisioning is serialized per owner by the lock,
 * so the count and the write that makes it true cannot interleave (the old
 * plain SELECT let two requests at N−1 both pass).
 */
export async function countUsedWorlds(ownerId: string, exceptRequestId: string): Promise<number> {
  const chats = await db()
    .select({ id: characterChats.id })
    .from(characterChats)
    .where(
      and(eq(characterChats.ownerId, ownerId), eq(characterChats.engineAuthority, "successor_narrative_view")),
    );
  const chatIds = new Set(chats.map((chat) => chat.id));
  const inFlight = await db()
    .select({ requestId: simProvisioningRequests.requestId, chatId: simProvisioningRequests.chatId })
    .from(simProvisioningRequests)
    .where(
      and(
        eq(simProvisioningRequests.ownerId, ownerId),
        inArray(simProvisioningRequests.state, [...simProvisioningPendingStates]),
        ne(simProvisioningRequests.requestId, exceptRequestId),
      ),
    );
  const pending = inFlight.filter((row) => row.chatId === null || !chatIds.has(row.chatId)).length;
  return chatIds.size + pending;
}
