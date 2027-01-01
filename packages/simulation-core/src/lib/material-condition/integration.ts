import type { BodyMeterDefinition, BodyMeterState, BodyModifier } from "../../contracts/bodies";
import {
  itemConditionRegistryByVersion,
  itemConditionRegistryVersion,
  type ItemConditionIntegrationDerivation,
  type ItemConditionModifier,
  type ItemConditionMeterState,
  type ItemConditionRegistryVersion,
} from "../../contracts/material-condition";
import { modifiersLiveAt, type MeterIntegrationView } from "../bodies";
import { compareStableText } from "../hash";

/** One item's condition state: its meters and every live-or-not modifier row. */
export interface ItemConditionView {
  itemId: string;
  registryVersion: ItemConditionRegistryVersion;
  meters: readonly ItemConditionMeterState[];
  modifiers: readonly ItemConditionModifier[];
}

/**
 * Build the body-shaped `MeterIntegrationView` `integrateMeterValue` and
 * `solveNextThresholdCrossing` require, from item-condition-shaped state.
 * `actorId`/`registryVersion` on the shim are never read by either function —
 * they exist solely so the object satisfies `BodyMeterState`'s/`BodyModifier`'s
 * required fields.
 */
export function toMeterIntegrationView(
  definition: BodyMeterDefinition,
  state: ItemConditionMeterState,
  modifiers: readonly ItemConditionModifier[],
): MeterIntegrationView {
  return {
    definition,
    state: {
      actorId: state.itemId,
      meterKey: state.meterKey,
      valueFixedPoint: state.valueFixedPoint,
      baselineFixedPoint: state.baselineFixedPoint,
      lastIntegratedAtStorySecond: state.lastIntegratedAtStorySecond,
      registryVersion: state.registryVersion,
    } as unknown as BodyMeterState,
    modifiers: modifiers.map(
      (modifier) =>
        ({
          id: modifier.id,
          actorId: modifier.itemId,
          meterKey: modifier.meterKey,
          operation: modifier.operation,
          stackingGroup: modifier.stackingGroup,
          priority: modifier.priority,
          validFromStorySecond: modifier.validFromStorySecond,
          validUntilStorySecond: modifier.validUntilStorySecond,
          visibility: modifier.visibility,
          sourceEventId: modifier.sourceEventId,
        }) as unknown as BodyModifier,
    ),
  };
}

/** The definition + state + this-meter's-only modifiers for one item's meter, or undefined if unknown. */
export function meterViewOfItem(view: ItemConditionView, meterKey: string): MeterIntegrationView | undefined {
  const definition = itemConditionRegistryByVersion[view.registryVersion]?.find(
    (candidate) => candidate.key === meterKey,
  );
  const state = view.meters.find((candidate) => candidate.meterKey === meterKey);
  if (!definition || !state) return undefined;
  const modifiers = view.modifiers.filter((modifier) => modifier.meterKey === meterKey);
  return toMeterIntegrationView(definition, state, modifiers);
}

export function itemConditionCapturedDerivation(
  meterView: MeterIntegrationView,
  atStorySecond: number,
): ItemConditionIntegrationDerivation {
  return {
    fromValueFixedPoint: meterView.state.valueFixedPoint,
    fromStorySecond: meterView.state.lastIntegratedAtStorySecond,
    activeModifierIds: modifiersLiveAt(meterView.modifiers, atStorySecond)
      .map((modifier) => modifier.id)
      .sort(compareStableText),
    registryVersion: itemConditionRegistryVersion,
  } as unknown as ItemConditionIntegrationDerivation;
}
