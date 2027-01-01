import { composeSimulationId } from "../../contracts/identity";
import {
  itemConditionInitializedEventSchema,
  itemConditionMeterStateSchema,
  itemConditionRegistryByVersion,
  itemConditionRegistryVersion,
  type ItemConditionInitializedEvent,
  type ItemConditionMeterState,
  type ItemConditionRegistryVersion,
} from "../../contracts/material-condition";
import type { BodyBranchMeta, BodyEventCommandContext } from "../bodies";
import { simulationHash } from "../hash";

/**
 * Mirrors `deriveBodyModifierId`: the upstream id may itself be derived
 * (a worn-window modifier's id is derived from a transfer command id), so the
 * variable-length part is hash-compacted rather than concatenated (the E3.5
 * compact-id lesson — see `deriveBodyConditionId`).
 */
export function deriveItemConditionModifierId(
  branchId: string,
  commandOrEventId: string,
  ordinal: number,
): string {
  return composeSimulationId("item-condition-modifier", [
    branchId,
    simulationHash({ commandOrEventId }),
    String(ordinal),
  ]);
}

/**
 * Versioned by `armedAtSequence` (mirrors `bodyThresholdUniquenessKey`): each
 * re-arm is a distinct alarm, which is what makes `resolve_item_condition_
 * threshold`'s fire-time staleness check exact — a re-arm produced by a later
 * material write retires the earlier alarm's uniqueness key implicitly by
 * never matching it again.
 */
export function itemConditionThresholdUniquenessKey(
  itemId: string,
  meterKey: string,
  thresholdKey: string,
  armedAtSequence: number,
): string {
  return composeSimulationId("item-condition-threshold", [
    itemId,
    meterKey,
    thresholdKey,
    String(armedAtSequence),
  ]);
}

/** Prefix matching every armed threshold alarm for one item + meter, any threshold key or arming sequence. */
export function itemConditionThresholdUniquenessKeyPrefix(itemId: string, meterKey: string): string {
  return `${composeSimulationId("item-condition-threshold", [itemId, meterKey])}:`;
}

// ---------------------------------------------------------------------------
// Shared resolver plumbing (mirrors bodies/events.ts)
// ---------------------------------------------------------------------------
export interface ItemConditionRejection<TCode extends string> {
  ok: false;
  code: TCode;
  publicReason: string;
}

export function rejection<TCode extends string>(code: TCode, publicReason: string): ItemConditionRejection<TCode> {
  return { ok: false, code, publicReason };
}

export function eventEnvelope(
  view: BodyBranchMeta,
  command: BodyEventCommandContext,
  sequence: number,
  suffix: string,
) {
  return {
    id: composeSimulationId("event", [view.branchId, command.id, suffix]),
    worldId: view.worldId,
    branchId: view.branchId,
    sequence,
    storySecond: view.storySecond,
    schemaVersion: 1,
    rulesetVersion: view.rulesetVersion,
    derivationVersion: itemConditionRegistryVersion,
    commandId: command.id,
    correlationId: command.correlationId,
    recordedAtWallClock: command.submittedAtWallClock,
  };
}

// ---------------------------------------------------------------------------
// Initialization (lazy: a store calls this the first time a tracked item's
// condition state is needed — there is no dedicated command)
// ---------------------------------------------------------------------------
export function initialConditionMetersFor(input: {
  itemId: string;
  atStorySecond: number;
  registryVersion?: ItemConditionRegistryVersion;
}): ItemConditionMeterState[] {
  const registryVersion = input.registryVersion ?? itemConditionRegistryVersion;
  const registry = itemConditionRegistryByVersion[registryVersion];
  return registry.map((definition) =>
    itemConditionMeterStateSchema.parse({
      itemId: input.itemId,
      meterKey: definition.key,
      valueFixedPoint: definition.initialFixedPoint,
      baselineFixedPoint: definition.baselineFixedPoint,
      lastIntegratedAtStorySecond: input.atStorySecond,
      registryVersion,
    }),
  );
}

export function buildItemConditionInitializedEvent(input: {
  view: BodyBranchMeta;
  command: BodyEventCommandContext;
  itemId: string;
  meters: readonly ItemConditionMeterState[];
  sequence: number;
  registryVersion?: ItemConditionRegistryVersion;
  causationId?: string;
}): ItemConditionInitializedEvent {
  const registryVersion = input.registryVersion ?? itemConditionRegistryVersion;
  return itemConditionInitializedEventSchema.parse({
    ...eventEnvelope(input.view, input.command, input.sequence, `item-condition-initialized-${input.itemId}`),
    type: "item_condition_initialized",
    ...(input.causationId === undefined ? {} : { causationId: input.causationId }),
    actorIds: [],
    entityIds: [input.itemId],
    payload: {
      itemId: input.itemId,
      registryVersion,
      meters: input.meters.map((meter) => ({
        meterKey: meter.meterKey,
        valueFixedPoint: meter.valueFixedPoint,
        baselineFixedPoint: meter.baselineFixedPoint,
      })),
    },
  });
}
