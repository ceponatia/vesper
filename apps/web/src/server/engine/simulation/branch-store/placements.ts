import { isAccessEvent, isMovementEvent } from "@vesper/simulation-core/contracts/branching";
import { replaySpaceHistory, spaceSeedForReplay } from "@vesper/simulation-core/space";
import { simCharacters, simItemHoldings, simItems } from "@/server/db";
import { holdingRowFieldsForLocus } from "../material-rows";
import {
  insertSpaceRows,
  loadSpaceRows,
  spaceProjectionFromRows,
  spaceRowInsertsForProjection,
} from "../space-store";
import type { SimTx } from "../trigger-projector";
import type { ForkReplayCut } from "./replay-input";
import type { MaterialsProjection } from "@vesper/simulation-core/contracts/materials";
import type { DurableBranchState } from "./reads";
import type { SpaceProjection } from "@vesper/simulation-core/contracts/space";

export async function materializeForkItems(
  tx: SimTx,
  cut: ForkReplayCut,
  childProjection: MaterialsProjection,
): Promise<void> {
  const { childBranchId, inherited } = cut;

  // Materialize the child's typed projections from the replayed state. The
  // statics are the (non-evented) seed copies; placements and their
  // last-touched sequences come from the replay, not the parent's rows. A
  // touch is any material event naming the item — a placement move
  // (transfer/destroy) or an ownership reassignment — so `updatedSequence`
  // always reflects the most recent thing replay knows about the item.
  const lastPlacedSequence = new Map<string, number>();
  for (const event of inherited) {
    if (
      event.type === "item_transferred" ||
      event.type === "item_destroyed" ||
      event.type === "item_ownership_set"
    ) {
      lastPlacedSequence.set(event.payload.itemId, event.sequence);
    } else if (event.type === "item_instantiated_from_promotion") {
      // A promoted item's FIRST appearance IS its instantiation — without
      // this, its child holdings row would wrongly default to sequence 0.
      lastPlacedSequence.set(event.payload.item.id, event.sequence);
    }
  }
  if (childProjection.actors.length > 0) {
    await tx.insert(simCharacters).values(
      childProjection.actors.map((actor) => ({
        branchId: childBranchId,
        characterId: actor.id,
        name: actor.name,
      })),
    );
  }
  if (childProjection.items.length > 0) {
    await tx.insert(simItems).values(
      childProjection.items.map((item) => ({
        branchId: childBranchId,
        itemId: item.id,
        name: item.name,
        materialKindKey: item.materialKindKey ?? null,
        ownerActorId: item.ownerActorId,
        containerCapacityCount: item.container?.capacityCount ?? null,
        containerAccess: item.container?.access ?? null,
        conditionTracked: item.conditionTracked,
        // A STATIC: the child copies the parent's blueprint the way it copies
        // `name`, so a fork replays the same garment construction rather than
        // re-deriving one from a library row that may have changed since.
        garmentBlueprint: item.garmentBlueprint ?? null,
      })),
    );
    // `sim_item_garment_state` rows are deliberately NOT copied here: the
    // presentation/condition projection is evented, so a fork child
    // materializes it by replaying its own events, not by cloning rows.
    await tx.insert(simItemHoldings).values(
      childProjection.items.map((item) => ({
        branchId: childBranchId,
        itemId: item.id,
        ...holdingRowFieldsForLocus(item.locus),
        updatedSequence: lastPlacedSequence.get(item.id) ?? 0,
      })),
    );
  }
}

export async function materializeForkSpace(
  tx: SimTx,
  cut: ForkReplayCut,
  parent: { id: string; worldId: string; rulesetVersion: string },
  parentState: DurableBranchState,
): Promise<SpaceProjection> {
  const { childBranchId, inherited, rootOriginStorySecond } = cut;
  const { ancestry } = parentState;

  // E3.1 space: topology statics copy over; loci and journeys are rebuilt by
  // replaying inherited movement events onto the reverse-derived origin seed
  // — the same R4 rules items follow, so a fork mid-journey keeps the child
  // in transit and its pending arrival trigger re-arms through the trigger
  // ledger above.
  const parentRow = ancestry.rows[0];
  if (!parentRow) throw new Error("Simulation branch not found");
  const parentSpace = spaceProjectionFromRows(
    {
      worldId: parent.worldId,
      branchId: parent.id,
      rulesetVersion: parent.rulesetVersion,
      version: parentRow.version,
      headSequence: parentRow.headSequence,
      storySecond: parentRow.storySecond,
    },
    await loadSpaceRows(tx, parent.id),
  );
  const childSpaceSeed = spaceSeedForReplay({
    branchId: childBranchId,
    current: parentSpace,
    events: parentState.events,
    originStorySecond: rootOriginStorySecond,
  });
  const childSpace = replaySpaceHistory({
    seed: childSpaceSeed,
    events: inherited,
  });
  const spaceSequenceByActor = new Map<string, number>();
  const spaceSequenceByJourney = new Map<string, number>();
  for (const event of inherited) {
    if (isMovementEvent(event)) {
      for (const eventActorId of event.actorIds) spaceSequenceByActor.set(eventActorId, event.sequence);
      spaceSequenceByJourney.set(event.payload.journeyId, event.sequence);
    } else if (isAccessEvent(event)) {
      for (const eventActorId of event.actorIds) spaceSequenceByActor.set(eventActorId, event.sequence);
    } else if (event.type === "actor_materialized_from_aggregate") {
      // E6.4: a materialized actor's FIRST locus IS the materialization —
      // without this, the child locus row would wrongly default to
      // sequence 0 (the promoted-item lastPlacedSequence rule).
      spaceSequenceByActor.set(event.payload.actorId, event.sequence);
    }
  }
  await insertSpaceRows(
    tx,
    spaceRowInsertsForProjection(childBranchId, childSpace, spaceSequenceByActor, spaceSequenceByJourney),
  );

  return childSpaceSeed;
}
