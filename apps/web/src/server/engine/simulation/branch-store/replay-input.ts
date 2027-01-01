import type { BranchForkInput, SimulationBranchEvent } from "@vesper/simulation-core/contracts/branching";

/** Shared replay inputs for the projection writers inside one locked fork transaction. */
export interface ForkReplayCut {
  readonly childBranchId: BranchForkInput["childBranchId"];
  readonly inherited: readonly SimulationBranchEvent[];
  readonly rootOriginStorySecond: number;
}
