import { composeSimulationId } from "../../contracts/identity";

export function compareStableText(left: string, right: string): number {
  if (left < right) return -1;
  if (left > right) return 1;
  return 0;
}

export function sortedUnique<T extends string>(values: readonly T[]): T[] {
  return [...new Set(values)].sort(compareStableText);
}

export function deriveActivityId(branchId: string, commandId: string): string {
  return composeSimulationId("activity", [branchId, commandId]);
}

/** The stable per-activity key the completion trigger schedules under. */
export function activityCompletionUniquenessKey(activityInstanceId: string): string {
  return composeSimulationId("activity-completion", [activityInstanceId]);
}

/**
 * E5.2 (the carried E3.4 note): a RESUMED completion re-arms under an
 * attempt-versioned key, because the original key's row was retired at
 * interruption and branch-unique keys never resurrect. Length-prefixed parts
 * keep the un-versioned key a true prefix of every versioned one, so the
 * cancel/complete retirement sweep catches both with one starts_with.
 */
export function activityCompletionResumeUniquenessKey(
  activityInstanceId: string,
  armedAtSequence: number,
): string {
  return composeSimulationId("activity-completion", [activityInstanceId, String(armedAtSequence)]);
}

export interface ActivityBranchMeta {
  worldId: string;
  branchId: string;
  rulesetVersion: string;
  headSequence: number;
  storySecond: number;
}
