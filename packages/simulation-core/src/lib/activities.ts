// Pure activity commands, claims and replay. Start and completion reuse the
// material kernel for resource reservation and consumption respectively.

export {
  deriveActivityId,
  activityCompletionUniquenessKey,
  activityCompletionResumeUniquenessKey,
} from "./activities/shared";
export {
  heldClaimsForActor,
  actorHoldsBodyClaim,
} from "./activities/claims";
export {
  resolveStartActivity,
  type StartActivityResolutionView,
  type StartResolution,
} from "./activities/start";
export {
  resolveCompleteActivity,
  type CompleteActivityResolutionView,
  type CompleteResolution,
} from "./activities/complete";
export {
  resolveCancelActivity,
  resolveResumeActivity,
  type CancelActivityResolutionView,
  type CancelResolution,
  type ResumeActivityResolutionView,
  type ResumeResolution,
} from "./activities/cancel-resume";
export {
  sortActivitiesProjection,
  applyActivityEvent,
  replayActivitiesHistory,
  emptyActivitiesSeed,
  type ActivitiesReplayInput,
} from "./activities/projection";
export {
  closeContextualTurn, contextualStateSchema, resolveContextualTurn,
  type ContextualMotive, type ContextualScene, type ContextualState, type ContextualTurn,
} from "./contextual-chat";
