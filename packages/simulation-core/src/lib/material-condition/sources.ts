import type { BodySourceOperation } from "../../contracts/bodies";
import {
  itemConditionMeterStateSchema,
  itemConditionRegistryVersion,
  itemConditionSourceAppliedEventSchema,
  type ApplyItemConditionSourceCommand,
  type ApplyItemConditionSourceRejectionCode,
  type ItemConditionMeterState,
  type ItemConditionSourceAppliedEvent,
  type ItemConditionSourceKind,
  type ItemConditionThresholdCrossedEvent,
} from "../../contracts/material-condition";
import type { TriggerScheduledEvent } from "../../contracts/scheduler";
import {
  integrateMeterValue,
  type BodyBranchMeta,
  type BodyEventCommandContext,
  type MeterIntegrationView,
} from "../bodies";
import {
  containerAccessAllowed,
  resolveRootLocus,
  rootZoneId,
  type MaterialResolutionView,
} from "../material-locus";
import { eventEnvelope, type ItemConditionRejection, rejection } from "./events";
import {
  itemConditionCapturedDerivation,
  type ItemConditionView,
  meterViewOfItem,
  toMeterIntegrationView,
} from "./integration";
import { buildInstantCrossingEvents, rearmItemConditionThresholdTrigger } from "./thresholds";

function sourceValueAfter(
  operation: BodySourceOperation,
  integrated: number,
  baselineFixedPoint: number,
): number {
  switch (operation.kind) {
    case "set":
      return operation.valueFixedPoint;
    case "add":
      return Math.max(0, Math.min(10_000, integrated + operation.deltaFixedPoint));
    case "reset_to_baseline":
      return baselineFixedPoint;
  }
}

function buildItemConditionSourceEvent(args: {
  view: BodyBranchMeta;
  command: BodyEventCommandContext;
  itemId: string;
  meterKey: string;
  sourceKind: ItemConditionSourceKind;
  operation: BodySourceOperation;
  meterView: MeterIntegrationView;
  sequence: number;
  suffix: string;
  causationId?: string;
}): { event: ItemConditionSourceAppliedEvent; nextState: ItemConditionMeterState; integratedBeforeFixedPoint: number } {
  const integrated = integrateMeterValue(args.meterView, args.view.storySecond);
  const valueAfter = sourceValueAfter(args.operation, integrated, args.meterView.state.baselineFixedPoint);

  const event = itemConditionSourceAppliedEventSchema.parse({
    ...eventEnvelope(args.view, args.command, args.sequence, args.suffix),
    type: "item_condition_source_applied",
    ...(args.causationId === undefined ? {} : { causationId: args.causationId }),
    actorIds: [],
    entityIds: [args.itemId],
    payload: {
      itemId: args.itemId,
      meterKey: args.meterKey,
      sourceKind: args.sourceKind,
      operation: args.operation,
      valueAfterFixedPoint: valueAfter,
      derived: itemConditionCapturedDerivation(args.meterView, args.view.storySecond),
    },
  });

  const nextState = itemConditionMeterStateSchema.parse({
    itemId: args.itemId,
    meterKey: args.meterKey,
    valueFixedPoint: valueAfter,
    baselineFixedPoint: args.meterView.state.baselineFixedPoint,
    lastIntegratedAtStorySecond: args.view.storySecond,
    registryVersion: itemConditionRegistryVersion,
  });

  return { event, nextState, integratedBeforeFixedPoint: integrated };
}

// ---------------------------------------------------------------------------
// ApplyItemConditionSource (an actor cleans/adjusts a tracked item they can reach)
// ---------------------------------------------------------------------------
export interface ItemConditionResolutionView extends BodyBranchMeta {
  /** Absent means the item is not condition-tracked (or its state doesn't exist yet). */
  condition?: ItemConditionView;
  /**
   * Co-located witnesses, captured by the store, for an instantly-crossed
   * noticeable threshold (the capture idiom). Defaults to none — a store
   * that doesn't supply it simply witnesses nothing, never wrongly.
   */
  coLocatedActorIds?: readonly string[];
}

export interface ApplyItemConditionSourceResolution {
  ok: true;
  meter: ItemConditionMeterState;
  events: [ItemConditionSourceAppliedEvent, ...(ItemConditionThresholdCrossedEvent | TriggerScheduledEvent)[]];
}

/**
 * Pure resolver for `apply_item_condition_source`. Validation reuses the
 * source-side subset of transfer law exactly as `consume_item` does
 * (`resolveConsumeItemFromView` in `../materials.ts`): reach without an
 * asserted source locus, so no staleness check, plus the item-condition-
 * specific `condition_not_tracked`/`unknown_meter_key` pair.
 */
export function resolveApplyItemConditionSource(
  view: ItemConditionResolutionView,
  command: ApplyItemConditionSourceCommand,
  materialView: MaterialResolutionView,
): ItemConditionRejection<ApplyItemConditionSourceRejectionCode> | ApplyItemConditionSourceResolution {
  const { actorId, itemId, sourceKind, meterKey, operation } = command.payload;

  if (command.branchId !== view.branchId) {
    return rejection("branch_mismatch", "That world branch is unavailable.");
  }
  if (!materialView.actorById(actorId)) return rejection("actor_not_found", "That actor is unavailable.");
  if (!command.principal.controlledActorIds.includes(actorId)) {
    return rejection("unauthorized_actor", "You cannot direct that actor.");
  }
  const actorZoneId = materialView.actorZoneId(actorId);
  if (actorZoneId === null) {
    return rejection("actor_not_embodied", "They are not anywhere they can do that.");
  }
  const item = materialView.itemById(itemId);
  if (!item) return rejection("item_not_found", "That item is unavailable.");
  if (item.locus.kind === "gone") return rejection("item_gone", "That item is gone.");
  if (!view.condition) return rejection("condition_not_tracked", "That item's condition is not tracked.");
  const meterView = meterViewOfItem(view.condition, meterKey);
  if (!meterView) return rejection("unknown_meter_key", "That item condition meter is unknown.");

  const root = resolveRootLocus(item.locus, materialView.itemById);
  if (rootZoneId(root, materialView) !== actorZoneId) {
    return rejection("root_not_colocated", "That item is not within reach.");
  }
  if (root.kind === "actor" && root.actorId !== actorId) {
    return item.locus.kind === "worn"
      ? rejection("worn_by_other", "That is worn by someone else.")
      : rejection("held_by_other", "That is in someone else's keeping.");
  }
  if (item.locus.kind === "container" && !containerAccessAllowed(materialView, item.locus.containerItemId, actorId)) {
    return rejection("container_access_denied", "That container is closed to them.");
  }
  if (materialView.reservingActivityId(itemId) !== null) {
    return rejection("item_reserved", "That is reserved for something else right now.");
  }

  const { event, nextState, integratedBeforeFixedPoint } = buildItemConditionSourceEvent({
    view,
    command,
    itemId,
    meterKey,
    sourceKind,
    operation,
    meterView,
    sequence: view.headSequence + 1,
    suffix: "item-condition-source",
  });

  const instant = buildInstantCrossingEvents({
    view,
    command,
    itemId,
    meterView,
    beforeValueFixedPoint: integratedBeforeFixedPoint,
    afterValueFixedPoint: nextState.valueFixedPoint,
    coLocatedActorIds: view.coLocatedActorIds ?? [],
    causationId: event.id,
    startSequence: event.sequence + 1,
  });

  const modifiersForMeter = view.condition.modifiers.filter((modifier) => modifier.meterKey === meterKey);
  const rearm = rearmItemConditionThresholdTrigger({
    view,
    command,
    itemId,
    meterView: toMeterIntegrationView(meterView.definition, nextState, modifiersForMeter),
    sequence: instant.nextSequence,
    causationId: event.id,
    armedAtSequence: event.sequence,
  });

  return {
    ok: true,
    meter: nextState,
    events: [event, ...instant.events, ...(rearm ? [rearm] : [])],
  };
}

// ---------------------------------------------------------------------------
// Use-disposition condition deltas (completion path)
// ---------------------------------------------------------------------------
export interface UseConditionDeltaInput {
  meterKey: string;
  deltaFixedPoint: number;
}

export interface UseConditionDeltaItem {
  itemId: string;
  condition: ItemConditionView;
  deltas: readonly UseConditionDeltaInput[];
}

export interface UseConditionDeltasResult {
  events: (ItemConditionSourceAppliedEvent | ItemConditionThresholdCrossedEvent | TriggerScheduledEvent)[];
  meterUpdates: ItemConditionMeterState[];
  nextSequence: number;
}

/**
 * Build the trailing `item_condition_source_applied` (sourceKind "use")
 * events for every use-disposition reserved TRACKED item's authored
 * `useConditionDeltas`, causation-chained to the completion's own event with
 * one running sequence counter (the `buildConsumptionBodyEffects` precedent
 * in `../materials.ts`). Untracked items simply never appear in `input.items`
 * — the caller (`resolveCompleteActivity`) filters for `conditionTracked`.
 * `wear`'s `driftLaw: "none"` means it can never be armed through
 * `solveNextThresholdCrossing` (no drift, no future crossing to solve) — a
 * delta that carries it across `worn_out` is detected synchronously here via
 * `buildInstantCrossingEvents`, the only way that threshold can ever fire.
 */
export function buildUseConditionDeltas(input: {
  view: BodyBranchMeta;
  command: BodyEventCommandContext;
  items: readonly UseConditionDeltaItem[];
  causationEventId: string;
  startSequence: number;
  /** Co-located witnesses, captured by the store, for an instantly-crossed noticeable threshold. */
  coLocatedActorIds?: readonly string[];
}): UseConditionDeltasResult {
  const events: (ItemConditionSourceAppliedEvent | ItemConditionThresholdCrossedEvent | TriggerScheduledEvent)[] =
    [];
  const meterUpdates: ItemConditionMeterState[] = [];
  let sequence = input.startSequence;

  for (const item of input.items) {
    for (const [index, delta] of item.deltas.entries()) {
      const meterView = meterViewOfItem(item.condition, delta.meterKey);
      // Defensive only: authored data always names a registered meter key.
      if (!meterView) continue;
      const { event, nextState, integratedBeforeFixedPoint } = buildItemConditionSourceEvent({
        view: input.view,
        command: input.command,
        itemId: item.itemId,
        meterKey: delta.meterKey,
        sourceKind: "use",
        operation: { kind: "add", deltaFixedPoint: delta.deltaFixedPoint },
        meterView,
        sequence,
        suffix: `item-condition-use-${item.itemId}-${index}`,
        causationId: input.causationEventId,
      });
      events.push(event);
      meterUpdates.push(nextState);
      sequence = event.sequence + 1;

      const instant = buildInstantCrossingEvents({
        view: input.view,
        command: input.command,
        itemId: item.itemId,
        meterView,
        beforeValueFixedPoint: integratedBeforeFixedPoint,
        afterValueFixedPoint: nextState.valueFixedPoint,
        coLocatedActorIds: input.coLocatedActorIds ?? [],
        causationId: event.id,
        startSequence: sequence,
      });
      events.push(...instant.events);
      sequence = instant.nextSequence;

      const modifiersForMeter = item.condition.modifiers.filter(
        (modifier) => modifier.meterKey === delta.meterKey,
      );
      const rearm = rearmItemConditionThresholdTrigger({
        view: input.view,
        command: input.command,
        itemId: item.itemId,
        meterView: toMeterIntegrationView(meterView.definition, nextState, modifiersForMeter),
        sequence,
        causationId: event.id,
        armedAtSequence: event.sequence,
      });
      if (rearm) {
        events.push(rearm);
        sequence += 1;
      }
    }
  }
  return { events, meterUpdates, nextSequence: sequence };
}
