import { and, eq } from "drizzle-orm";
import { z } from "zod";
import { authoredRecordToLive } from "@/contracts";
import { newId } from "@/lib/ids";
import { parseOr } from "@/lib/parse";
import {
  deriveProvisioningStamp,
  provisioningPayloadHash,
  PROVISIONING_STALE_AFTER_DELETE,
} from "@vesper/simulation-core/provisioning";
import { provisioningError, provisioningOk, type ProvisioningResult } from "./result";
import { characterChats, worldChatMembers, db, simProvisioningRequests } from "@/server/db";
import { log } from "@/server/log";
import { resolveWorldSeed, saveWorldSeed } from "../../world-character-source";
import { setChatEngineAuthority } from "../../chat-authority";
import { seedChatState } from "../../chat-state/seed";
import { loadChatWardrobeWithStatus } from "../../chat-wardrobe";
import { submitDurableRecordRelationshipEntry } from "../social-store";
import { provisionStarterWorld } from "../starter-world";
import { successorWardrobeSeed, type SuccessorWardrobeSeedGarment } from "./wardrobe-seed";
import {
  cleanupPartialProvision,
  updateRecord,
  readLiveReadyRecord,
  retireStaleRecord,
  countUsedWorlds,
  type ProvisioningRecord,
  type ProvisioningState,
  type ProvisionedSoFar,
  type LiveReadyRecord,
} from "./provisioning-record";

/** Per-user cap on successor chats — each one carries a whole provisioned world. */
const MAX_SUCCESSOR_CHATS = 25;

/** The 201 body a finished provision resolves to — recorded verbatim for replay. */
const provisionResponseSchema = z.object({
  id: z.string().min(1),
  worldId: z.string().min(1),
  branchId: z.string().min(1),
});
type ProvisionResponse = z.infer<typeof provisionResponseSchema>;

/** Ordinal rank of each state, so "have we passed this step?" is one comparison. */
const STATE_RANK: Record<ProvisioningState, number> = {
  requested: 0,
  world_created: 1,
  chat_created: 2,
  relationships_seeded: 3,
  ready: 4,
  failed: 0,
};

function tooManyWorlds(used: number): ProvisioningResult {
  // The rate-limit family's metadata idiom, minus `retry`: like the storage
  // quota, a world slot frees when the owner deletes one — an action, not an
  // instant, so advertising a retry time would be a lie.
  return provisioningOk(
    {
      error: {
        code: "too_many_worlds",
        message: `you already have ${MAX_SUCCESSOR_CHATS} worlds; delete one first`,
        limit: MAX_SUCCESSOR_CHATS,
        used,
      },
    },
    409,
  );
}

interface ProvisionInput {
  ownerId: string;
  ownerName: string;
  requestId: string;
  characterId: string;
  title: string;
}

/**
 * Run (or finish) one provision under the owner lock. Returns the response to
 * send. Every step is skipped when the record says it already committed, and
 * every step is idempotent anyway — the belt for the crash-in-the-middle-of-a-
 * step case the record cannot see.
 */
export async function runProvisioning(input: ProvisionInput): Promise<ProvisioningResult> {
  const { ownerId, requestId } = input;
  const payloadHash = provisioningPayloadHash({ characterId: input.characterId, title: input.title });

  const [existing] = await db()
    .select({
      state: simProvisioningRequests.state,
      payloadHash: simProvisioningRequests.payloadHash,
      worldId: simProvisioningRequests.worldId,
      branchId: simProvisioningRequests.branchId,
      chatId: simProvisioningRequests.chatId,
      response: simProvisioningRequests.response,
      httpStatus: simProvisioningRequests.httpStatus,
      error: simProvisioningRequests.error,
    })
    .from(simProvisioningRequests)
    .where(and(eq(simProvisioningRequests.ownerId, ownerId), eq(simProvisioningRequests.requestId, requestId)))
    .limit(1);
  const record: ProvisioningRecord | undefined = existing;

  let resumeFrom: ProvisioningState = "requested";
  const built: ProvisionedSoFar = { worldId: null, chatId: null };

  // A reused key carrying a DIFFERENT ask is a client bug — never replay an
  // unrelated world (the `sim_command_requests` guard, owner-scoped). Checked
  // before anything else, so a mismatch can never touch the library or the cap.
  if (record && record.payloadHash !== payloadHash) {
    return provisioningError("idempotency_mismatch", "this request id was already used for a different world", 409);
  }
  // #197 — a `failed` record still CARRYING ids and marked
  // `PROVISIONING_STALE_AFTER_DELETE` is `deleteChat`'s belt: the delete already
  // retired the row, and the refusal it implies has not been reported to this
  // key's client yet. Retiring it nulls those ids, so the next POST with the
  // same key is an ordinary failed → retry and rebuilds. Ahead of the library
  // lookup, like the replay below, so a deleted world answers the same way
  // whether or not the character it was born from survived.
  if (record?.state === "failed" && record.error === PROVISIONING_STALE_AFTER_DELETE && record.chatId !== null) {
    return retireStaleRecord(ownerId, requestId, record);
  }

  /**
   * The `ready` row re-read together with proof of its live world graph — set
   * only when that row cannot be replayed, and then the ONLY ids this request
   * may finish the world from. The `record` loaded above is a stale snapshot
   * from here on: `ready` is the one state that trusts its stored ids without
   * rebuilding anything, so trusting that older read is precisely the race
   * Codex found (see {@link readLiveReadyRecord}).
   */
  let resumeOnLive: LiveReadyRecord | null = null;
  if (record?.state === "ready") {
    const liveReady = await readLiveReadyRecord(ownerId, requestId);
    if (!liveReady) {
      // Either the world is gone or a concurrent delete already retired the
      // record — from here those are the same fact and get the same answer.
      // `retireStaleRecord`'s UPDATE is idempotent, so re-writing failed+stale
      // over a row the delete just retired changes nothing.
      return retireStaleRecord(ownerId, requestId, record);
    }
    if (liveReady.httpStatus !== null) {
      // Verbatim replay: one world, one chat, one 201 — no matter how many taps.
      // Ahead of the library lookup too: a finished world stays replayable even
      // if the character it was born from has since been deleted.
      const replayed = parseOr(provisionResponseSchema.nullable(), liveReady.response, null, undefined, "sim_provisioning_requests.response");
      if (replayed) return provisioningOk(replayed, liveReady.httpStatus);
      // A `ready` row whose recorded body no longer parses cannot be replayed
      // honestly; re-running is safe (every step is idempotent) so degrade to that.
      log.warn("engine.sim.provisioning", "ready record carried an unreadable response; re-running the provision", {
        code: "provisioning.replay_unreadable",
        ownerId,
        requestId,
      });
    }
    // Nothing replayable — an unreadable body, or a `ready` row that never
    // recorded a status. Either way the world itself was just proved alive, so
    // finish it from THOSE ids rather than the older snapshot's.
    resumeOnLive = liveReady;
  }

  const stamp = deriveProvisioningStamp(ownerId, requestId);
  const branchId = `stw-${stamp}-branch`;
  const actorId = `stw-${stamp}-primary`;
  const seed = await resolveWorldSeed(ownerId, input.characterId, branchId, actorId);
  if (seed.status === "source_missing") return provisioningError("not_found", "that character is not in your library", 404);
  if (seed.status === "source_invalid") return provisioningError("invalid_profile", "Review the character profile before creating a world.", 409);
  const { character } = seed;

  if (record) {
    if (resumeOnLive) {
      // The ids come from the ATOMIC read, never the older snapshot: a resume
      // that ran on tombstones would rebuild against a world that no longer
      // exists just as surely as a replay would return one.
      resumeFrom = "relationships_seeded";
      built.worldId = resumeOnLive.worldId;
      built.chatId = resumeOnLive.chatId;
    } else if (record.state === "failed") {
      // Its cleanup already removed the graph, so the derived ids are free:
      // reset and build again from scratch under the SAME stamp.
      await updateRecord(ownerId, requestId, {
        state: "requested",
        worldId: null,
        branchId: null,
        chatId: null,
        response: null,
        httpStatus: null,
        error: null,
        completedAt: null,
      });
      resumeFrom = "requested";
    } else {
      // A crash remnant: resume from where the record says it got to. The lock
      // is single-holder, so no live peer is still working this key.
      resumeFrom = record.state;
      built.worldId = record.worldId;
      built.chatId = record.chatId;
    }
  } else {
    // Only a genuinely NEW request is charged against the cap; a resume or a
    // replay of an already-counted world must never be turned away.
    const used = await countUsedWorlds(ownerId, requestId);
    if (used >= MAX_SUCCESSOR_CHATS) return tooManyWorlds(used);
    await db()
      .insert(simProvisioningRequests)
      .values({ ownerId, requestId, payloadHash, state: "requested" })
      .onConflictDoNothing();
  }

  const reached = STATE_RANK[resumeFrom];
  // R5: the character's authored default outfit becomes WORN world
  // items at birth — resolved through the same wardrobe seam the character-chat
  // seed uses, so the outfit chip shows the same clothes, now from world truth.
  const { profile } = character;

  try {
    // --- Step 1: the world. Idempotent on the derived stamp, so this both
    // creates a fresh world and completes a half-built one. The wardrobe load
    // is a MINT input, not a display read: unknown coverage must refuse before
    // `provisionStarterWorld` can persist an empty/partial outfit forever.
    const wornIds = seedChatState(profile).wornItemIds;
    let primaryGarments: SuccessorWardrobeSeedGarment[] = [];
    if (character.scope === "library" && reached < STATE_RANK.world_created && wornIds.length > 0) {
      const load = await loadChatWardrobeWithStatus(ownerId, wornIds);
      const seed = successorWardrobeSeed(load);
      if (!seed.ok) {
        throw new Error(
          `starter wardrobe unavailable (${seed.reason}${seed.itemIds.length > 0 ? `: ${seed.itemIds.join(",")}` : ""})`,
        );
      }
      primaryGarments = seed.garments;
    }
    const world = await provisionStarterWorld({
      stamp,
      seedCharacters: (tx) => saveWorldSeed(tx, ownerId, branchId, actorId, character),
      playerName: (input.ownerName || "").split(/\s+/)[0] ?? "",
      primaryName: character.name,
      primaryGarments,
    });
    built.worldId = world.worldId;
    if (reached < STATE_RANK.world_created) {
      await updateRecord(ownerId, requestId, {
        state: "world_created",
        worldId: world.worldId,
        branchId: world.branchId,
      });
    }

    // --- Step 2: the chat. The insert and the record advance share ONE
    // transaction, so a crash can never leave a chat row this key cannot find.
    // (`built.chatId` carries a RESUMED chat only — a reset `failed` record left
    // it null, so a rebuild never reuses the chat id its cleanup deleted.)
    let chatId = built.chatId;
    if (reached < STATE_RANK.chat_created || chatId === null) {
      chatId = newId();
      const newChatId = chatId;
      await db().transaction(async (tx) => {
        await tx.insert(characterChats).values({
          id: newChatId,
          ownerId,
          title: input.title || `${character.name}'s world`,
        });
        // Fresh memory island: successor chats never join shared character-chat history.
        await tx
          .insert(worldChatMembers)
          .values({ chatId: newChatId, actorId: world.primaryActorId, memoryGroupId: newId(), sort: 0 });
        await tx
          .update(simProvisioningRequests)
          .set({ state: "chat_created", chatId: newChatId })
          .where(
            and(eq(simProvisioningRequests.ownerId, ownerId), eq(simProvisioningRequests.requestId, requestId)),
          );
      });
    }
    built.chatId = chatId;

    // --- Step 3: relationships. R5: an AUTHORED starting relationship becomes
    // an authored_prior ledger entry pair, weighted so the relationship read
    // round-trips the authored regard exactly (trust 36r + attraction 8r ⇒ blended 40r ⇒
    // regard r). No authored record ⇒ no prior ⇒ the ledger starts honest-empty
    // and the chip keeps the character-chat seed until evidence accumulates. The
    // idempotency keys are branch-derived and the branch id is now stable, so a
    // resume replays the recorded acceptance instead of writing a second pair.
    if (reached < STATE_RANK.relationships_seeded) {
      if (profile.playerRelationship) {
        const live = authoredRecordToLive(profile.playerRelationship);
        const weightOverride = {
          trustFixedPoint: live.regard * 36,
          attractionFixedPoint: live.regard * 8,
          resentmentFixedPoint: 0,
        };
        const detail = profile.playerRelationship.history.trim() || "authored starting relationship";
        for (const [from, to, name] of [
          [world.playerActorId, world.primaryActorId, "prior-toward-primary"],
          [world.primaryActorId, world.playerActorId, "prior-toward-player"],
        ] as const) {
          const seeded = await submitDurableRecordRelationshipEntry(
            {
              id: `${world.branchId}-cmd-${name}`,
              branchId: world.branchId,
              expectedVersion: 0,
              idempotencyKey: `${world.branchId}-${name}`,
              principal: { kind: "storyteller" as const, principalId: ownerId, controlledActorIds: [] },
              submittedAtWallClock: new Date().toISOString(),
              correlationId: `stw-seed-${world.branchId}`,
              type: "record_relationship_entry",
              schemaVersion: 1,
              // No storySecond override: the prior lands "now" so the relationship read's
              // time decay starts from the story's first moment, not before it.
              payload: { fromActorId: from, toActorId: to, kind: "authored_prior", detail: detail.slice(0, 500), weightOverride },
            },
            { admitAtLockedVersion: true },
          );
          if (seeded.status !== "accepted") {
            throw new Error(`the authored relationship could not seed: ${JSON.stringify(seeded)}`);
          }
        }
      }
      await updateRecord(ownerId, requestId, { state: "relationships_seeded" });
    }

    // --- Step 4: the authority flip, then `ready` with the recorded response.
    // The flip is a plain UPDATE, so re-running it after a crash is a no-op.
    const flipped = await setChatEngineAuthority({
      chatId,
      byUserId: ownerId,
      authority: "successor_narrative_view",
      // R5 knowledge/memory: the recall routes for successor chats from birth.
      ragEligibility: true,
      simBranchId: world.branchId,
      simPlayerActorId: world.playerActorId,
      simPrimaryActorId: world.primaryActorId,
    });
    if (!flipped) throw new Error("the chat could not be routed to the successor engine");

    const response: ProvisionResponse = { id: chatId, worldId: world.worldId, branchId: world.branchId };
    await updateRecord(ownerId, requestId, {
      state: "ready",
      response,
      httpStatus: 201,
      completedAt: new Date(),
    });
    return provisioningOk(response, 201);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    await cleanupPartialProvision(built, ownerId, requestId);
    await updateRecord(ownerId, requestId, {
      state: "failed",
      worldId: null,
      branchId: null,
      chatId: null,
      error: detail.slice(0, 1_000),
      completedAt: new Date(),
    }).catch((updateError: unknown) => {
      log.warn("engine.sim.provisioning", "could not record the provisioning failure", {
        code: "provisioning.record_failed",
        ownerId,
        requestId,
        error: updateError instanceof Error ? updateError.message : String(updateError),
      });
    });
    // ONE honest diagnostic — the old `seed_failed` / `flip_failed` pair named
    // half-states that no longer exist, because nothing partial survives.
    log.warn("engine.sim.provisioning", "world provisioning failed and was rolled back", {
      code: "provisioning.failed",
      ownerId,
      requestId,
      error: detail,
    });
    return provisioningError("provision_failed", "the world could not be created; nothing was left behind — try again", 500);
  }
}
