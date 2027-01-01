import type { BodyMeterDefinition, BodyThresholdDefinition } from "../../contracts/bodies";
import { composeSimulationId } from "../../contracts/identity";
import {
  itemConditionMeterStateSchema,
  itemConditionThresholdCrossedEventSchema,
  type ItemConditionMeterState,
  type ItemConditionThresholdCrossedEvent,
  type ResolveItemConditionThresholdCommand,
  type ResolveItemConditionThresholdRejectionCode,
} from "../../contracts/material-condition";
import {
  itemConditionThresholdTriggerKind,
  schedulerDerivationVersion,
  triggerScheduledEventSchema,
  type TriggerScheduledEvent,
} from "../../contracts/scheduler";
import {
  integrateMeterValue,
  solveNextThresholdCrossing,
  thresholdCrossed,
  type BodyBranchMeta,
  type BodyEventCommandContext,
  type MeterIntegrationView,
} from "../bodies";
import { compareStableText } from "../hash";
import {
  itemConditionThresholdUniquenessKey,
  eventEnvelope,
  type ItemConditionRejection,
  rejection,
} from "./events";
import {
  itemConditionCapturedDerivation,
  type ItemConditionView,
  meterViewOfItem,
  toMeterIntegrationView,
} from "./integration";

/** Re-solve one item meter's alarm after a material write at `view.storySecond`. */
export function rearmItemConditionThresholdTrigger(input: {
  view: BodyBranchMeta;
  command: BodyEventCommandContext;
  itemId: string;
  meterView: MeterIntegrationView;
  sequence: number;
  causationId: string;
  armedAtSequence: number;
}): TriggerScheduledEvent | undefined {
  const crossing = solveNextThresholdCrossing(input.meterView, input.view.storySecond);
  if (!crossing) return undefined;
  const meterKey = input.meterView.definition.key;
  const uniquenessKey = itemConditionThresholdUniquenessKey(
    input.itemId,
    meterKey,
    crossing.threshold.key,
    input.armedAtSequence,
  );
  const templateId = composeSimulationId("template", [uniquenessKey]);
  return triggerScheduledEventSchema.parse({
    ...eventEnvelope(input.view, input.command, input.sequence, `arm-item-threshold-${meterKey}`),
    type: "trigger_scheduled",
    derivationVersion: schedulerDerivationVersion,
    causationId: input.causationId,
    actorIds: [],
    entityIds: [input.itemId],
    payload: {
      kind: itemConditionThresholdTriggerKind,
      triggerSchemaVersion: 1,
      dueStorySecond: crossing.crossesAtStorySecond,
      priority: 0,
      uniquenessKey,
      command: {
        id: templateId,
        branchId: input.view.branchId,
        expectedVersion: 0,
        idempotencyKey: templateId,
        principal: { kind: "system", principalId: "sim-scheduler", controlledActorIds: [] },
        submittedAtWallClock: input.command.submittedAtWallClock,
        correlationId: input.command.correlationId,
        schemaVersion: 1,
        type: "resolve_item_condition_threshold",
        payload: {
          itemId: input.itemId,
          meterKey,
          thresholdKey: crossing.threshold.key,
          armedAtSequence: input.armedAtSequence,
        },
      },
    },
  });
}

/**
 * Thresholds THIS write itself carried the value across (before/after,
 * excluding a boundary already crossed prior to this write). Necessary
 * because `solveNextThresholdCrossing` only ever solves a FUTURE crossing
 * via analytic drift — for a `driftLaw: "none"` meter (wear) there is no
 * drift to solve, so its `worn_out` threshold can NEVER be armed through the
 * scheduled-alarm path the meter kernel gives `cleanliness`; a discrete delta
 * is the only thing that ever moves it, so the crossing must be detected
 * synchronously, right here, or it can never fire at all.
 */
function instantlyCrossedThresholds(
  definition: BodyMeterDefinition,
  beforeValueFixedPoint: number,
  afterValueFixedPoint: number,
): BodyThresholdDefinition[] {
  return definition.thresholds.filter(
    (threshold) =>
      !thresholdCrossed(threshold, beforeValueFixedPoint) && thresholdCrossed(threshold, afterValueFixedPoint),
  );
}

function buildInstantThresholdCrossedEvent(input: {
  view: BodyBranchMeta;
  command: BodyEventCommandContext;
  itemId: string;
  meterView: MeterIntegrationView;
  threshold: BodyThresholdDefinition;
  valueFixedPoint: number;
  coLocatedActorIds: readonly string[];
  sequence: number;
  causationId: string;
}): ItemConditionThresholdCrossedEvent {
  const observerActorIds = input.threshold.noticeable
    ? [...new Set(input.coLocatedActorIds)].sort(compareStableText)
    : [];
  return itemConditionThresholdCrossedEventSchema.parse({
    ...eventEnvelope(
      input.view,
      input.command,
      input.sequence,
      `item-condition-threshold-instant-${input.meterView.definition.key}`,
    ),
    type: "item_condition_threshold_crossed",
    causationId: input.causationId,
    actorIds: [],
    entityIds: [input.itemId],
    payload: {
      itemId: input.itemId,
      meterKey: input.meterView.definition.key,
      thresholdKey: input.threshold.key,
      direction: input.threshold.direction,
      boundaryFixedPoint: input.threshold.boundaryFixedPoint,
      valueFixedPoint: input.valueFixedPoint,
      observerActorIds,
      derived: itemConditionCapturedDerivation(input.meterView, input.view.storySecond),
    },
  });
}

/**
 * Build every instantly-crossed threshold event for one source write, in
 * registry-declared order, with a running sequence counter — shared by
 * `resolveApplyItemConditionSource` and `buildUseConditionDeltas` so both
 * source-application entry points detect instant crossings identically.
 */
export function buildInstantCrossingEvents(input: {
  view: BodyBranchMeta;
  command: BodyEventCommandContext;
  itemId: string;
  meterView: MeterIntegrationView;
  beforeValueFixedPoint: number;
  afterValueFixedPoint: number;
  coLocatedActorIds: readonly string[];
  causationId: string;
  startSequence: number;
}): { events: ItemConditionThresholdCrossedEvent[]; nextSequence: number } {
  const crossed = instantlyCrossedThresholds(
    input.meterView.definition,
    input.beforeValueFixedPoint,
    input.afterValueFixedPoint,
  );
  const events: ItemConditionThresholdCrossedEvent[] = [];
  let sequence = input.startSequence;
  for (const threshold of crossed) {
    events.push(
      buildInstantThresholdCrossedEvent({
        view: input.view,
        command: input.command,
        itemId: input.itemId,
        meterView: input.meterView,
        threshold,
        valueFixedPoint: input.afterValueFixedPoint,
        coLocatedActorIds: input.coLocatedActorIds,
        sequence,
        causationId: input.causationId,
      }),
    );
    sequence += 1;
  }
  return { events, nextSequence: sequence };
}

export interface ItemConditionThresholdResolutionView extends BodyBranchMeta {
  condition?: ItemConditionView;
  /** Co-located witnesses, captured by the store for noticeable thresholds. */
  coLocatedActorIds: readonly string[];
}

export interface ItemConditionThresholdResolution {
  ok: true;
  meter: ItemConditionMeterState;
  events: [ItemConditionThresholdCrossedEvent, ...TriggerScheduledEvent[]];
}

/** Mirrors `resolveBodyThreshold`: re-validate against the kernel's own integration, staleness fails closed. */
export function resolveItemConditionThreshold(
  view: ItemConditionThresholdResolutionView,
  command: ResolveItemConditionThresholdCommand,
): ItemConditionRejection<ResolveItemConditionThresholdRejectionCode> | ItemConditionThresholdResolution {
  if (command.branchId !== view.branchId) {
    return rejection("branch_mismatch", "That world branch is unavailable.");
  }
  if (command.principal.kind !== "system") {
    return rejection("unauthorized_principal", "Item limits resolve on the world's clock only.");
  }
  if (!view.condition) return rejection("condition_not_tracked", "That item's condition is not tracked.");
  const meterView = meterViewOfItem(view.condition, command.payload.meterKey);
  if (!meterView) return rejection("unknown_meter_key", "That item condition meter is unknown.");
  const threshold = meterView.definition.thresholds.find(
    (candidate) => candidate.key === command.payload.thresholdKey,
  );
  if (!threshold) return rejection("unknown_threshold_key", "That item limit is unknown.");

  const valueNow = integrateMeterValue(meterView, view.storySecond);
  if (!thresholdCrossed(threshold, valueNow)) {
    return rejection("threshold_stale", "That limit is no longer being crossed.");
  }

  const observerActorIds = threshold.noticeable
    ? [...new Set(view.coLocatedActorIds)].sort(compareStableText)
    : [];
  const crossedEvent = itemConditionThresholdCrossedEventSchema.parse({
    ...eventEnvelope(view, command, view.headSequence + 1, "item-condition-threshold"),
    type: "item_condition_threshold_crossed",
    actorIds: [],
    entityIds: [command.payload.itemId],
    payload: {
      itemId: command.payload.itemId,
      meterKey: command.payload.meterKey,
      thresholdKey: threshold.key,
      direction: threshold.direction,
      boundaryFixedPoint: threshold.boundaryFixedPoint,
      valueFixedPoint: valueNow,
      observerActorIds,
      derived: itemConditionCapturedDerivation(meterView, view.storySecond),
    },
  });

  const nextState = itemConditionMeterStateSchema.parse({
    itemId: command.payload.itemId,
    meterKey: command.payload.meterKey,
    valueFixedPoint: valueNow,
    baselineFixedPoint: meterView.state.baselineFixedPoint,
    lastIntegratedAtStorySecond: view.storySecond,
    registryVersion: view.condition.registryVersion,
  });

  const modifiersForMeter = view.condition.modifiers.filter(
    (modifier) => modifier.meterKey === command.payload.meterKey,
  );
  const rearm = rearmItemConditionThresholdTrigger({
    view,
    command,
    itemId: command.payload.itemId,
    meterView: toMeterIntegrationView(meterView.definition, nextState, modifiersForMeter),
    sequence: crossedEvent.sequence + 1,
    causationId: crossedEvent.id,
    armedAtSequence: crossedEvent.sequence,
  });

  return { ok: true, meter: nextState, events: rearm ? [crossedEvent, rearm] : [crossedEvent] };
}
