import type { SimulationBranchEvent } from "../../contracts/branching";
import {
  itemConditionMeterStateSchema,
  itemConditionModifierSchema,
  itemConditionsProjectionSchema,
  type ItemConditionMeterState,
  type ItemConditionsProjection,
} from "../../contracts/material-condition";
import { compareStableText } from "../hash";

export function sortItemConditionsProjection(projection: ItemConditionsProjection): ItemConditionsProjection {
  return itemConditionsProjectionSchema.parse({
    ...projection,
    meters: [...projection.meters].sort(
      (left, right) =>
        compareStableText(left.itemId, right.itemId) || compareStableText(left.meterKey, right.meterKey),
    ),
    modifiers: [...projection.modifiers].sort((left, right) => compareStableText(left.id, right.id)),
  });
}

function replaceItemMeter(
  meters: readonly ItemConditionMeterState[],
  itemId: string,
  meterKey: string,
  eventType: string,
  valueFixedPoint: number,
  storySecond: number,
): ItemConditionMeterState[] {
  const existing = meters.find((candidate) => candidate.itemId === itemId && candidate.meterKey === meterKey);
  if (!existing) throw new Error(`${eventType} replay references a missing item condition meter`);
  const next = itemConditionMeterStateSchema.parse({
    ...existing,
    valueFixedPoint,
    lastIntegratedAtStorySecond: storySecond,
  });
  return meters.map((candidate) =>
    candidate.itemId === itemId && candidate.meterKey === meterKey ? next : candidate,
  );
}

/** Pure synchronous projector for the item-condition event family. */
export function applyItemConditionEvent(
  projection: ItemConditionsProjection,
  event: SimulationBranchEvent,
): ItemConditionsProjection {
  const bumped = { ...projection, headSequence: event.sequence, storySecond: event.storySecond };
  switch (event.type) {
    case "item_condition_initialized": {
      const meters = event.payload.meters.map((meter) =>
        itemConditionMeterStateSchema.parse({
          itemId: event.payload.itemId,
          meterKey: meter.meterKey,
          valueFixedPoint: meter.valueFixedPoint,
          baselineFixedPoint: meter.baselineFixedPoint,
          lastIntegratedAtStorySecond: event.storySecond,
          registryVersion: event.payload.registryVersion,
        }),
      );
      return sortItemConditionsProjection({ ...bumped, meters: [...projection.meters, ...meters] });
    }
    case "item_condition_source_applied":
      return sortItemConditionsProjection({
        ...bumped,
        meters: replaceItemMeter(
          projection.meters,
          event.payload.itemId,
          event.payload.meterKey,
          event.type,
          event.payload.valueAfterFixedPoint,
          event.storySecond,
        ),
      });
    case "item_condition_modifier_applied":
      // No meter-value boundary write here (the payload carries none, unlike
      // bodies' flattened body_modifier_applied): integrateMeterValue folds
      // this modifier's validFrom purely at the next query regardless, so
      // omitting the write is exact, not an approximation.
      return sortItemConditionsProjection({
        ...bumped,
        modifiers: [...projection.modifiers, event.payload.modifier],
      });
    case "item_condition_modifier_ended": {
      const existing = projection.modifiers.find((candidate) => candidate.id === event.payload.modifierId);
      if (!existing) throw new Error("item_condition_modifier_ended replay references a missing modifier");
      const ended = itemConditionModifierSchema.parse({
        ...existing,
        validUntilStorySecond: Math.max(event.storySecond, existing.validFromStorySecond + 1),
      });
      return sortItemConditionsProjection({
        ...bumped,
        modifiers: projection.modifiers.map((modifier) => (modifier.id === ended.id ? ended : modifier)),
      });
    }
    case "item_condition_threshold_crossed":
      return sortItemConditionsProjection({
        ...bumped,
        meters: replaceItemMeter(
          projection.meters,
          event.payload.itemId,
          event.payload.meterKey,
          event.type,
          event.payload.valueFixedPoint,
          event.storySecond,
        ),
      });
    case "garment_operation_applied":
    case "item_transferred":
    case "item_destroyed":
    case "item_consumed":
    case "item_ownership_set":
    case "trigger_scheduled":
    case "journey_planned":
    case "actor_departed":
    case "journey_delayed":
    case "journey_interrupted":
    case "actor_arrived":
    case "journey_abandoned":
    case "activity_started":
    case "activity_completed":
    case "activity_cancelled":
    case "activity_failed":
    case "activity_interrupted":
    case "activity_resumed":
    case "commitment_created":
    case "pressure_raised":
    case "commitment_kept":
    case "commitment_late":
    case "commitment_missed":
    case "engagement_opened":
    case "engagement_ended":
    case "engagement_interrupted":
    case "engagement_winding_down":
    case "zone_entered":
    case "storyteller_relocation":
    case "speech_act_delivered":
    case "disclosure_made":
    case "soft_canon_recorded":
    case "soft_canon_promoted":
    case "soft_canon_demoted":
    case "body_initialized":
    case "body_source_applied":
    case "body_modifier_applied":
    case "body_condition_applied":
    case "body_condition_ended":
    case "body_threshold_crossed":
    case "body_collapsed":
    case "household_created":
    case "household_membership_set":
    case "material_lot_initialized":
    case "material_lot_adjusted":
    case "material_lot_transferred":
    case "means_band_set":
    case "household_restock_routine_configured":
    case "item_instantiated_from_promotion":
    case "household_restock_fulfilled":
    case "household_restock_deferred":
    case "relationship_entry_authored":
    case "relationship_change_recorded":
    case "consent_escalation_resolved":
    case "pressure_acknowledged":
    case "actor_lod_assigned":
    case "routine_policy_resolved":
    case "cohort_created":
    case "cohort_adjusted":
    case "world_character_profile_imported":
    case "actor_materialized_from_aggregate":
      // Non-item-condition families advance the boundary without touching this projection.
      return itemConditionsProjectionSchema.parse(bumped);
  }
}

export interface ItemConditionReplayInput {
  /** Item conditions are fully evented: a branch-origin seed holds none (R3). */
  seed: ItemConditionsProjection;
  events: readonly SimulationBranchEvent[];
}

/** Fold one branch's full logical stream into its item-conditions projection. */
export function replayItemConditionHistory(input: ItemConditionReplayInput): ItemConditionsProjection {
  const seed = sortItemConditionsProjection(itemConditionsProjectionSchema.parse(input.seed));
  const events = [...input.events].sort((left, right) => left.sequence - right.sequence);
  let projection = seed;
  const commandIds = new Set<string>();
  let lastSequence = seed.headSequence;
  for (const event of events) {
    if (event.sequence !== lastSequence + 1) {
      throw new Error(
        `Item condition replay sequence gap: expected ${lastSequence + 1}, received ${event.sequence}`,
      );
    }
    if (event.commandId) commandIds.add(event.commandId);
    projection = applyItemConditionEvent(projection, event);
    lastSequence = event.sequence;
  }
  return itemConditionsProjectionSchema.parse({
    ...projection,
    version: seed.version + commandIds.size,
  });
}

/** The empty branch-origin item-conditions seed. */
export function emptyItemConditionSeed(branchId: string, originStorySecond: number): ItemConditionsProjection {
  return itemConditionsProjectionSchema.parse({
    branchId,
    headSequence: 0,
    version: 0,
    storySecond: originStorySecond,
    meters: [],
    modifiers: [],
  });
}
