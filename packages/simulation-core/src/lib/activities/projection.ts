import {
  activitiesProjectionSchema,
  activityInstanceSchema,
  activityPhaseTransitions,
  type ActivitiesProjection,
  type ActivityInstance,
  type ActivityPhase,
} from "../../contracts/activities";
import type { SimulationBranchEvent } from "../../contracts/branching";
import { compareStableText } from "./shared";

function assertActivityTransition(from: ActivityPhase, to: ActivityPhase, activityId: string): void {
  if (!activityPhaseTransitions[from].includes(to)) {
    throw new Error(`Illegal activity transition ${from} → ${to} for ${activityId}`);
  }
}

// ---------------------------------------------------------------------------
// Activities projection: projectors and replay
// ---------------------------------------------------------------------------
export function sortActivitiesProjection(projection: ActivitiesProjection): ActivitiesProjection {
  return activitiesProjectionSchema.parse({
    ...projection,
    activities: [...projection.activities].sort((a, b) => compareStableText(a.id, b.id)),
  });
}

function updateActivity(
  projection: ActivitiesProjection,
  activityInstanceId: string,
  eventType: string,
  transform: (activity: ActivityInstance) => ActivityInstance,
): ActivityInstance[] {
  const existing = projection.activities.find((candidate) => candidate.id === activityInstanceId);
  if (!existing) throw new Error(`${eventType} replay references a missing activity`);
  const next = transform(existing);
  assertActivityTransition(existing.phase, next.phase, existing.id);
  return projection.activities.map((candidate) => (candidate.id === next.id ? next : candidate));
}

/** Pure synchronous projector for the activity event family. */
export function applyActivityEvent(
  projection: ActivitiesProjection,
  event: SimulationBranchEvent,
): ActivitiesProjection {
  const bumped = { ...projection, headSequence: event.sequence, storySecond: event.storySecond };
  switch (event.type) {
    case "activity_started": {
      if (!event.commandId) throw new Error("activity_started replay requires a command identity");
      const activity = activityInstanceSchema.parse({
        id: event.payload.activityInstanceId,
        actionDefinitionId: event.payload.actionDefinitionId,
        actionVersion: event.payload.actionVersion,
        actorIds: event.actorIds,
        zoneId: event.payload.zoneId,
        phase: "active",
        startedAt: event.payload.startedAt,
        expectedCompleteAt: event.payload.expectedCompleteAt,
        progressFixedPoint: 0,
        claims: event.payload.claims,
        reservedItemIds: event.payload.reservedItemIds,
        sourceCommandId: event.commandId,
      });
      return sortActivitiesProjection({ ...bumped, activities: [...projection.activities, activity] });
    }
    case "activity_completed":
      return sortActivitiesProjection({
        ...bumped,
        activities: updateActivity(projection, event.payload.activityInstanceId, event.type, (activity) =>
          activityInstanceSchema.parse({ ...activity, phase: "completed", progressFixedPoint: 1_000_000 }),
        ),
      });
    case "activity_cancelled":
      return sortActivitiesProjection({
        ...bumped,
        activities: updateActivity(projection, event.payload.activityInstanceId, event.type, (activity) =>
          activityInstanceSchema.parse({ ...activity, phase: "cancelled" }),
        ),
      });
    case "activity_failed":
      return sortActivitiesProjection({
        ...bumped,
        activities: updateActivity(projection, event.payload.activityInstanceId, event.type, (activity) =>
          activityInstanceSchema.parse({ ...activity, phase: "failed" }),
        ),
      });
    case "activity_interrupted":
      return sortActivitiesProjection({
        ...bumped,
        activities: updateActivity(projection, event.payload.activityInstanceId, event.type, (activity) =>
          activityInstanceSchema.parse({
            ...activity,
            phase: "interrupted",
            progressFixedPoint: event.payload.progressFixedPoint,
          }),
        ),
      });
    case "activity_resumed":
      return sortActivitiesProjection({
        ...bumped,
        activities: updateActivity(projection, event.payload.activityInstanceId, event.type, (activity) =>
          activityInstanceSchema.parse({
            ...activity,
            phase: "active",
            expectedCompleteAt: event.payload.newExpectedCompleteAt,
            // Rebase the window so the total span is preserved: a second
            // interruption's progress math sees one consistent [start, end].
            ...(activity.startedAt !== undefined && activity.expectedCompleteAt !== undefined
              ? {
                  startedAt:
                    event.payload.newExpectedCompleteAt -
                    (activity.expectedCompleteAt - activity.startedAt),
                }
              : {}),
          }),
        ),
      });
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
    case "item_condition_initialized":
    case "item_condition_source_applied":
    case "item_condition_modifier_applied":
    case "item_condition_modifier_ended":
    case "item_condition_threshold_crossed":
    case "garment_operation_applied":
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
      // Non-activity families advance the boundary without touching activities.
      return activitiesProjectionSchema.parse(bumped);
  }
}

export interface ActivitiesReplayInput {
  /** Activities are fully evented: a branch-origin seed holds none (R3). */
  seed: ActivitiesProjection;
  events: readonly SimulationBranchEvent[];
}

/** Fold one branch's full logical stream into its activities projection. */
export function replayActivitiesHistory(input: ActivitiesReplayInput): ActivitiesProjection {
  const seed = sortActivitiesProjection(activitiesProjectionSchema.parse(input.seed));
  const events = [...input.events].sort((left, right) => left.sequence - right.sequence);
  let projection = seed;
  const commandIds = new Set<string>();
  let lastSequence = seed.headSequence;
  for (const event of events) {
    if (event.sequence !== lastSequence + 1) {
      throw new Error(`Activities replay sequence gap: expected ${lastSequence + 1}, received ${event.sequence}`);
    }
    if (event.commandId) commandIds.add(event.commandId);
    projection = applyActivityEvent(projection, event);
    lastSequence = event.sequence;
  }
  return activitiesProjectionSchema.parse({
    ...projection,
    version: seed.version + commandIds.size,
  });
}

/** The empty branch-origin activities seed. */
export function emptyActivitiesSeed(branchId: string, originStorySecond: number): ActivitiesProjection {
  return activitiesProjectionSchema.parse({
    branchId,
    headSequence: 0,
    version: 0,
    storySecond: originStorySecond,
    activities: [],
  });
}
