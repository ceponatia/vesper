import { and, desc, eq, lte, or } from "drizzle-orm";
import { worldCharacterProfileImportedEventSchema } from "@vesper/simulation-core/contracts/branching";
import { branchHeadSequenceSchema, composeSimulationId } from "@vesper/simulation-core/contracts/identity";
import { newId } from "@/lib/ids";
import { simCharacters, worldCharacterRevisions } from "@/server/db";
import { loadBranchAncestry } from "./branch-store";
import { advanceLockedBranch, appendSimulationEvent, type LockedBranchView } from "./command-runner";
import type { SimTx } from "./trigger-projector";

/**
 * Read the latest revision visible at a branch boundary. The branch inherits
 * each ancestor only through its fork point, even when an ancestor or sibling
 * imported a new profile at the same sequence on its own timeline.
 * The caller authorizes the branch and actor before using this reader.
 */
export async function readWorldCharacterRevision(
  executor: Pick<SimTx, "select">,
  branchId: string,
  actorId: string,
  throughSequence?: number,
): Promise<typeof worldCharacterRevisions.$inferSelect | undefined> {
  const ancestry = await loadBranchAncestry(executor, branchId);
  const branch = ancestry.rows[0];
  if (!branch) throw new Error("Simulation branch not found");
  const head = branch.headSequence;
  const boundary = throughSequence === undefined ? head : branchHeadSequenceSchema.parse(throughSequence);
  if (boundary > head) throw new Error("Cannot read a character revision past the branch head");

  const ranges = ancestry.ranges.map(({ branchId, maxSequence }) =>
    and(
      eq(worldCharacterRevisions.branchId, branchId),
      lte(worldCharacterRevisions.sequence, Math.min(boundary, maxSequence)),
    ),
  );
  const [revision] = await executor
    .select()
    .from(worldCharacterRevisions)
    .where(and(eq(worldCharacterRevisions.actorId, actorId), or(...ranges)))
    .orderBy(desc(worldCharacterRevisions.sequence))
    .limit(1);
  return revision;
}

/**
 * Assign an import its own replay boundary without moving the story clock.
 * Invoke only after authorizing and locking the branch and resolving the
 * import under that lock. In the same transaction, persist its profile
 * revision with the returned sequence. The import service owns retry safety.
 */
export async function recordWorldCharacterImport(
  tx: SimTx,
  branch: LockedBranchView,
  target: { actorId: string; name: string; rosterOnly?: { previousName: string } },
): Promise<number> {
  const { actorId, name, rosterOnly } = target;
  const actorKey = and(eq(simCharacters.branchId, branch.id), eq(simCharacters.characterId, actorId));
  const [actor] = await tx.select({ name: simCharacters.name }).from(simCharacters).where(actorKey);
  if (rosterOnly && actor) throw new Error("Cannot record a roster-only import for a simulated actor");
  const previousName = actor?.name ?? rosterOnly?.previousName;
  if (previousName === undefined) throw new Error("Cannot import a profile for a missing world actor");

  const sequence = branch.headSequence + 1;
  // Distinct command IDs let replay advance the version for each import,
  // even when two imports occur at the same story time with no play in between.
  const commandId = newId();
  const event = worldCharacterProfileImportedEventSchema.parse({
    id: composeSimulationId("world-character-import", [branch.id, String(sequence)]),
    worldId: branch.worldId,
    branchId: branch.id,
    sequence,
    storySecond: branch.storySecond,
    type: "world_character_profile_imported",
    schemaVersion: 1,
    rulesetVersion: branch.rulesetVersion,
    commandId,
    correlationId: commandId,
    actorIds: rosterOnly ? [] : [actorId],
    entityIds: [],
    recordedAtWallClock: new Date().toISOString(),
    payload: { actorId, previousName, name, ...(rosterOnly ? { rosterOnly: true } : {}) },
  });

  await appendSimulationEvent(tx, event);
  if (actor && event.payload.name !== actor.name) {
    await tx.update(simCharacters).set({ name: event.payload.name }).where(actorKey);
  }
  await advanceLockedBranch(tx, branch, event.sequence);
  return event.sequence;
}
