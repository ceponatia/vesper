// Item conditions reuse the body kernel's fixed-point integration and threshold
// search. Only the item's transient integration view adapts those shared shapes;
// the item condition events and projection retain their own contract.

export {
  meterViewOfItem,
  type ItemConditionView,
} from "./material-condition/integration";
export {
  deriveItemConditionModifierId,
  itemConditionThresholdUniquenessKey,
  itemConditionThresholdUniquenessKeyPrefix,
  initialConditionMetersFor,
  buildItemConditionInitializedEvent,
} from "./material-condition/events";
export {
  resolveItemConditionThreshold,
  type ItemConditionThresholdResolutionView,
  type ItemConditionThresholdResolution,
} from "./material-condition/thresholds";
export {
  resolveApplyItemConditionSource,
  buildUseConditionDeltas,
  type ItemConditionResolutionView,
  type ApplyItemConditionSourceResolution,
  type UseConditionDeltaInput,
  type UseConditionDeltaItem,
  type UseConditionDeltasResult,
} from "./material-condition/sources";
export {
  WORN_WINDOW_STACKING_GROUP,
  WORN_WINDOW_CLEANLINESS_RATE_ADD_FIXED_POINT,
  buildWornWindowTransition,
  type WornWindowTransitionResult,
} from "./material-condition/worn-window";
export {
  sortItemConditionsProjection,
  applyItemConditionEvent,
  replayItemConditionHistory,
  emptyItemConditionSeed,
  type ItemConditionReplayInput,
} from "./material-condition/projection";
