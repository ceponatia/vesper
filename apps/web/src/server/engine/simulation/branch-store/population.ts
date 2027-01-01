import { emptyCohortsSeed, replayCohortHistory } from "@vesper/simulation-core/cohorts";
import { emptyActorLodsSeed, replayActorLodHistory } from "@vesper/simulation-core/lod";
import { simActorLods, simCohorts } from "@/server/db";
import { cohortRowInsert } from "../cohort-store";
import { actorLodRowInsert } from "../lod-store";
import type { SimTx } from "../trigger-projector";
import type { ForkReplayCut } from "./replay-input";

export async function materializeForkPopulation(tx: SimTx, cut: ForkReplayCut): Promise<void> {
  const { childBranchId, inherited, rootOriginStorySecond } = cut;

  // E6.1 actor LODs: fully evented, replay from the empty seed —
  // an unassigned actor has no row on the parent and gets none on the
  // child (both read the registry defaults purely).
  const childActorLods = replayActorLodHistory({
    seed: emptyActorLodsSeed(childBranchId, rootOriginStorySecond),
    events: inherited,
  });
  const actorLodSequenceByActor = new Map<string, number>();
  for (const event of inherited) {
    if (event.type === "actor_lod_assigned") {
      actorLodSequenceByActor.set(event.payload.actorId, event.sequence);
    }
  }
  if (childActorLods.lods.length > 0) {
    await tx.insert(simActorLods).values(
      childActorLods.lods.map((state) =>
        actorLodRowInsert(childBranchId, state, actorLodSequenceByActor.get(state.actorId) ?? 0),
      ),
    );
  }

  // E6.3 cohorts: fully evented, replay from the empty seed —
  // conserved counts rebuild bit-identical and presence stays a pure read
  // on the child exactly as on the parent.
  const childCohorts = replayCohortHistory({
    seed: emptyCohortsSeed(childBranchId, rootOriginStorySecond),
    events: inherited,
  });
  const cohortSequenceById = new Map<string, number>();
  for (const event of inherited) {
    if (event.type === "cohort_created") {
      cohortSequenceById.set(event.payload.cohort.id, event.sequence);
    } else if (event.type === "cohort_adjusted") {
      cohortSequenceById.set(event.payload.cohortId, event.sequence);
    }
  }
  if (childCohorts.cohorts.length > 0) {
    await tx.insert(simCohorts).values(
      childCohorts.cohorts.map((cohort) =>
        cohortRowInsert(childBranchId, cohort, cohortSequenceById.get(cohort.id) ?? 0),
      ),
    );
  }
}
