// Stable entry point: ancestry-bounded reads and seed reconstruction in reads,
// the parent lock and ordered projection writes in fork.
export {
  loadBranchAncestry,
  readBranchAncestryEvents,
  assembleBranchState,
  readDurableBranchState,
  seedProjectionForReplay,
  type BranchAncestry,
  type DurableBranchState,
  type ReadBranchAncestryEventsOptions,
} from "./branch-store/reads";
export { forkBranch, type ForkBranchOptions } from "./branch-store/fork";
