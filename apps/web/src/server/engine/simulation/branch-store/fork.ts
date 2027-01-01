import { eq } from "drizzle-orm";
import {
  branchForkInputSchema,
  branchForkResultSchema,
  deriveSnapshotId,
  itemTransferSnapshotProjectionKind,
  itemTransferSnapshotSchemaVersion,
  simulationSnapshotSchema,
  type BranchForkResult,
} from "@vesper/simulation-core/contracts/branching";
import { materialsProjectionSchema } from "@vesper/simulation-core/contracts/materials";
import {
  itemTransferFeedConsumerKind,
  itemTransferFeedProjectionSchemaVersion,
} from "@vesper/simulation-core/contracts/outbox";
import { simulationHash } from "@vesper/simulation-core/hash";
import { replayBranchHistory } from "@vesper/simulation-core/replay";
import { db, simBranches, simConsumerCheckpoints, simSnapshots, simWorlds, type Db } from "@/server/db";
import type { ForkReplayCut } from "./replay-input";
import { loadBranchAncestry, assembleBranchState, seedProjectionForReplay } from "./reads";
import { materializeForkItems, materializeForkSpace } from "./placements";
import { materializeForkTriggers } from "./triggers";
import { materializeForkActivities } from "./activities";
import { materializeForkPhysicalState } from "./physical-state";
import { materializeForkHouseholds } from "./households";
import { materializeForkPopulation } from "./population";
import { materializeForkDerivedRecords } from "./derived-records";

export interface ForkBranchOptions {
  database?: Db;
  now?: Date;
}

/**
 * Fork a branch at a past sequence into a causally isolated child (R1/R4).
 * The child's state is produced by replaying ancestor events
 * 1..N through the same projectors that ran live — never by copying current
 * projection or trigger rows — and the child references ancestor events by
 * ancestry rather than owning copies, so its own row set starts empty.
 */
export async function forkBranch(
  rawInput: unknown,
  options: ForkBranchOptions = {},
): Promise<BranchForkResult> {
  const input = branchForkInputSchema.parse(rawInput);
  const database = options.database ?? db();
  const now = options.now ?? new Date();

  return database.transaction(async (tx) => {
    // History at or below the fork point is immutable, but the parent lock
    // keeps the head boundary stable while it is validated and serializes
    // against branch teardown.
    const [parent] = await tx
      .select({
        id: simBranches.id,
        worldId: simBranches.worldId,
        headSequence: simBranches.headSequence,
        rulesetVersion: simWorlds.rulesetVersion,
        worldStatus: simWorlds.status,
      })
      .from(simBranches)
      .innerJoin(simWorlds, eq(simWorlds.id, simBranches.worldId))
      .where(eq(simBranches.id, input.parentBranchId))
      .limit(1)
      .for("update", { of: simBranches });
    if (!parent) throw new Error("Cannot fork an unavailable branch");
    if (parent.worldStatus !== "active") throw new Error("Cannot fork a branch of an inactive world");
    if (input.atSequence > parent.headSequence) {
      throw new Error("Cannot fork past the parent's head sequence");
    }

    const ancestry = await loadBranchAncestry(tx, input.parentBranchId);
    const parentState = await assembleBranchState(tx, ancestry);
    const inherited = parentState.events.filter((event) => event.sequence <= input.atSequence);
    const boundaryBefore = inherited.at(-1);
    const boundaryAfter = parentState.events.find((event) => event.sequence === input.atSequence + 1);
    if (boundaryBefore && boundaryAfter && boundaryBefore.commandId === boundaryAfter.commandId) {
      throw new Error("Cannot fork inside a command's atomic event range");
    }

    const chainBranchIds = ancestry.chain.map((node) => node.branchId);
    const seed = seedProjectionForReplay({ branchId: input.childBranchId, state: parentState });
    const replay = replayBranchHistory({ seed, events: inherited, chainBranchIds });
    const forkStorySecond = boundaryBefore?.storySecond ?? ancestry.rootOriginStorySecond;
    const childProjection = materialsProjectionSchema.parse({
      ...replay.projection,
      storySecond: forkStorySecond,
    });
    const inheritedSnapshotChecksum = simulationHash(childProjection);

    await tx.insert(simBranches).values({
      id: input.childBranchId,
      worldId: parent.worldId,
      headSequence: input.atSequence,
      version: childProjection.version,
      storySecond: forkStorySecond,
      originStorySecond: forkStorySecond,
      parentBranchId: parent.id,
      forkSequence: input.atSequence,
      parentRulesetVersion: parent.rulesetVersion,
      parentEventSchemaVersion: inherited.reduce((max, event) => Math.max(max, event.schemaVersion), 1),
      forkedByPrincipalKind: input.principal.kind,
      forkedByPrincipalId: input.principal.principalId,
      forkReason: input.reason,
      inheritedSnapshotChecksum,
    });

    const cut: ForkReplayCut = {
      childBranchId: input.childBranchId,
      inherited,
      rootOriginStorySecond: ancestry.rootOriginStorySecond,
    };
    // Each projection writer participates in this same locked transaction.
    // Keep the order: placements precede triggers/topology, and observations
    // and knowledge depend on the space replay and commitments above them.
    await materializeForkItems(tx, cut, childProjection);
    const { pendingTriggerIds, completedTriggerIds } = await materializeForkTriggers(
      tx, cut, parent.worldId, replay.triggers, now,
    );
    const childSpaceSeed = await materializeForkSpace(tx, cut, parent, parentState);
    const childCommitments = await materializeForkActivities(tx, cut, parent.id);
    await materializeForkPhysicalState(tx, cut, parent.id);
    await materializeForkHouseholds(tx, cut);
    await materializeForkPopulation(tx, cut);
    await materializeForkDerivedRecords(tx, cut, childSpaceSeed, childCommitments);

    // Inherited delivery obligations were fulfilled on ancestor branches; the
    // child's consumer lane starts after the fork point (R4 — reference,
    // not copy, applies to disposable projections too).
    await tx.insert(simConsumerCheckpoints).values({
      consumerKind: itemTransferFeedConsumerKind,
      branchId: input.childBranchId,
      throughSequence: input.atSequence,
      projectionSchemaVersion: itemTransferFeedProjectionSchemaVersion,
    });

    // Snapshot the fork point (plan's default cadence: on fork + on demand) so
    // later replays of this child need not walk to the root.
    const snapshot = simulationSnapshotSchema.parse({
      id: deriveSnapshotId(input.childBranchId, itemTransferSnapshotProjectionKind, input.atSequence),
      worldId: parent.worldId,
      branchId: input.childBranchId,
      projectionKind: itemTransferSnapshotProjectionKind,
      sequence: input.atSequence,
      projectionSchemaVersion: itemTransferSnapshotSchemaVersion,
      rulesetVersion: parent.rulesetVersion,
      checksum: inheritedSnapshotChecksum,
      sourceFirstSequence: 0,
      sourceLastSequence: input.atSequence,
      payload: { projection: childProjection },
    });
    await tx.insert(simSnapshots).values(snapshot);

    return branchForkResultSchema.parse({
      childBranchId: input.childBranchId,
      parentBranchId: parent.id,
      worldId: parent.worldId,
      forkSequence: input.atSequence,
      forkStorySecond,
      version: childProjection.version,
      inheritedEventCount: inherited.length,
      inheritedSnapshotChecksum,
      pendingTriggerIds,
      completedTriggerIds,
      snapshotId: snapshot.id,
    });
  });
}
