import { isHouseholdEvent } from "@vesper/simulation-core/contracts/branching";
import {
  deriveMaterialLotRowKey,
  deriveMeansSubjectRowKey,
  emptyHouseholdsSeed,
  replayHouseholdsHistory,
} from "@vesper/simulation-core/households";
import {
  simHouseholdMembers,
  simHouseholdRestockRoutines,
  simHouseholds,
  simMaterialLots,
  simMeansBands,
} from "@/server/db";
import {
  householdMemberRowInsert,
  householdRestockRoutineRowInsert,
  householdRowInsert,
  materialLotRowInsert,
  meansBandRowInsert,
} from "../household-rows";
import type { SimTx } from "../trigger-projector";
import type { ForkReplayCut } from "./replay-input";

export async function materializeForkHouseholds(tx: SimTx, cut: ForkReplayCut): Promise<void> {
  const { childBranchId, inherited, rootOriginStorySecond } = cut;

  // E5.4 households: fully evented, its own projection —
  // replay from the empty seed, exactly like bodies/item condition.
  // Membership/lot/means-band/routine rows land on their last MATERIAL
  // write; a lazily-initialized lot a later command never touched again
  // keeps its own init sequence. `household_restock_due` alarms ride the
  // SAME shared trigger ledger every other domain's alarms use (built once,
  // above) — nothing household-specific happens for them here.
  const childHouseholds = replayHouseholdsHistory({
    seed: emptyHouseholdsSeed(childBranchId, rootOriginStorySecond),
    events: inherited,
  });
  const membershipSequenceByKey = new Map<string, number>();
  const lotSequenceByKey = new Map<string, number>();
  const meansBandSequenceByKey = new Map<string, number>();
  const restockRoutineSequenceByKey = new Map<string, number>();
  for (const event of inherited) {
    if (!isHouseholdEvent(event)) continue;
    switch (event.type) {
      case "household_created":
        // sim_households carries no updated_sequence column (no branching
        // discriminant to synthesize a per-row key against — see the
        // migration note above simHouseholds) — nothing to record.
        break;
      case "household_membership_set":
        membershipSequenceByKey.set(
          `${event.payload.householdId}:${event.payload.actorId}`,
          event.sequence,
        );
        break;
      case "material_lot_initialized":
      case "material_lot_adjusted":
        lotSequenceByKey.set(
          deriveMaterialLotRowKey(event.payload.locus, event.payload.materialKindKey),
          event.sequence,
        );
        break;
      case "material_lot_transferred":
        lotSequenceByKey.set(
          deriveMaterialLotRowKey(event.payload.fromLocus, event.payload.materialKindKey),
          event.sequence,
        );
        lotSequenceByKey.set(
          deriveMaterialLotRowKey(event.payload.toLocus, event.payload.materialKindKey),
          event.sequence,
        );
        break;
      case "means_band_set":
        meansBandSequenceByKey.set(deriveMeansSubjectRowKey(event.payload.subject), event.sequence);
        break;
      case "household_restock_routine_configured":
        restockRoutineSequenceByKey.set(
          `${event.payload.householdId}:${event.payload.materialKindKey}`,
          event.sequence,
        );
        break;
      case "item_instantiated_from_promotion":
      case "household_restock_fulfilled":
      case "household_restock_deferred":
        // Promotion touches only the materials projection (handled by the
        // item-holdings block above); a restock outcome mutates lots only
        // through its own causally-linked `material_lot_adjusted`
        // companion event, already recorded by that case.
        break;
    }
  }
  if (childHouseholds.households.length > 0) {
    await tx.insert(simHouseholds).values(
      childHouseholds.households.map((household) => householdRowInsert(childBranchId, household)),
    );
  }
  if (childHouseholds.memberships.length > 0) {
    await tx.insert(simHouseholdMembers).values(
      childHouseholds.memberships.map((membership) =>
        householdMemberRowInsert(
          childBranchId,
          membership,
          membershipSequenceByKey.get(`${membership.householdId}:${membership.actorId}`) ?? 0,
        ),
      ),
    );
  }
  if (childHouseholds.lots.length > 0) {
    await tx.insert(simMaterialLots).values(
      childHouseholds.lots.map((lot) =>
        materialLotRowInsert(
          childBranchId,
          lot,
          lotSequenceByKey.get(deriveMaterialLotRowKey(lot.locus, lot.materialKindKey)) ?? 0,
        ),
      ),
    );
  }
  if (childHouseholds.meansBands.length > 0) {
    await tx.insert(simMeansBands).values(
      childHouseholds.meansBands.map((band) =>
        meansBandRowInsert(
          childBranchId,
          band,
          meansBandSequenceByKey.get(deriveMeansSubjectRowKey(band.subject)) ?? 0,
        ),
      ),
    );
  }
  if (childHouseholds.restockRoutines.length > 0) {
    await tx.insert(simHouseholdRestockRoutines).values(
      childHouseholds.restockRoutines.map((routine) =>
        householdRestockRoutineRowInsert(
          childBranchId,
          routine,
          restockRoutineSequenceByKey.get(`${routine.householdId}:${routine.materialKindKey}`) ?? 0,
        ),
      ),
    );
  }
}
