import {
  activityCancelledEventSchema,
  activityInstanceSchema,
  activityPhaseTransitions,
  type SimulationActionDefinition,
  type ActivityCancelledEvent,
  type ActivityInstance,
  activityResumedEventSchema,
  type ActivityResumedEvent,
  type CancelActivityCommand,
  type CancelActivityRejectionCode,
  type ResumeActivityCommand,
  type ResumeActivityRejectionCode,
} from "../../contracts/activities";
import { composeSimulationId } from "../../contracts/identity";
import {
  activityCompletionTriggerKind,
  schedulerDerivationVersion,
  triggerScheduledEventSchema,
  type TriggerScheduledEvent,
} from "../../contracts/scheduler";
import { type ActivityBranchMeta, sortedUnique, activityCompletionResumeUniquenessKey } from "./shared";

// ---------------------------------------------------------------------------
// CancelActivity resolution
// ---------------------------------------------------------------------------
export interface CancelActivityResolutionView extends ActivityBranchMeta {
  activity?: ActivityInstance;
  interruptibility?: SimulationActionDefinition["interruptibility"];
  noticeability?: SimulationActionDefinition["noticeability"];
  zoneLocationId?: string;
  coLocatedActorIds: readonly string[];
}

interface CancelRejection {
  ok: false;
  code: CancelActivityRejectionCode;
  publicReason: string;
}

export interface CancelResolution {
  ok: true;
  activity: ActivityInstance;
  event: ActivityCancelledEvent;
}

function cancelRejection(code: CancelActivityRejectionCode, publicReason: string): CancelRejection {
  return { ok: false, code, publicReason };
}

export function resolveCancelActivity(
  view: CancelActivityResolutionView,
  command: CancelActivityCommand,
): CancelRejection | CancelResolution {
  if (command.branchId !== view.branchId) {
    return cancelRejection("branch_mismatch", "That world branch is unavailable.");
  }
  const activity = view.activity;
  if (!activity) return cancelRejection("activity_not_found", "That activity is unknown.");
  if (!activityPhaseTransitions[activity.phase].includes("cancelled")) {
    return cancelRejection("activity_not_cancellable", "That activity has already ended.");
  }
  if ((view.interruptibility ?? "free") === "locked") {
    return cancelRejection("activity_not_cancellable", "That cannot be stopped once begun.");
  }
  const controlsParticipant = activity.actorIds.some((actorId) =>
    command.principal.controlledActorIds.includes(actorId),
  );
  if (command.principal.kind !== "system" && !controlsParticipant) {
    return cancelRejection("unauthorized_actor", "You cannot stop that for them.");
  }

  const cancelledAt = view.storySecond;
  const observerActorIds =
    (view.noticeability ?? "obvious") === "obvious"
      ? sortedUnique([...view.coLocatedActorIds, ...activity.actorIds])
      : [...activity.actorIds];

  const event = activityCancelledEventSchema.parse({
    id: composeSimulationId("event", [view.branchId, command.id, "activity-cancelled"]),
    worldId: view.worldId,
    branchId: view.branchId,
    sequence: view.headSequence + 1,
    storySecond: cancelledAt,
    type: "activity_cancelled",
    schemaVersion: 1,
    rulesetVersion: view.rulesetVersion,
    commandId: command.id,
    correlationId: command.correlationId,
    actorIds: activity.actorIds,
    entityIds: sortedUnique([activity.id, activity.zoneId, ...activity.actorIds]),
    ...(view.zoneLocationId ? { locationId: view.zoneLocationId } : {}),
    recordedAtWallClock: command.submittedAtWallClock,
    payload: {
      activityInstanceId: activity.id,
      cancelledAt,
      reason: command.payload.reason,
      observerActorIds,
    },
  });

  const cancelled = activityInstanceSchema.parse({ ...activity, phase: "cancelled" });
  return { ok: true, activity: cancelled, event };
}

// ---------------------------------------------------------------------------
// ResumeActivity resolution (E5.2 — the carried E3.4 re-arm design note)
// ---------------------------------------------------------------------------
export interface ResumeActivityResolutionView extends ActivityBranchMeta {
  activity?: ActivityInstance;
  zoneLocationId?: string;
}

interface ResumeRejection {
  ok: false;
  code: ResumeActivityRejectionCode;
  publicReason: string;
}

export interface ResumeResolution {
  ok: true;
  activity: ActivityInstance;
  events: [ActivityResumedEvent, TriggerScheduledEvent];
}

function resumeRejection(code: ResumeActivityRejectionCode, publicReason: string): ResumeRejection {
  return { ok: false, code, publicReason };
}

/**
 * Pick an interrupted activity back up. The claims never released
 * (interrupted is claim-holding), so nothing re-validates them; what
 * DOES change is the completion alarm — retired at interruption, re-armed
 * here under an attempt-versioned uniqueness key at now + remaining, with
 * the window rebased so progress math survives repeated interruptions.
 */
export function resolveResumeActivity(
  view: ResumeActivityResolutionView,
  command: ResumeActivityCommand,
): ResumeRejection | ResumeResolution {
  if (command.branchId !== view.branchId) {
    return resumeRejection("branch_mismatch", "That world branch is unavailable.");
  }
  const activity = view.activity;
  if (!activity) return resumeRejection("activity_not_found", "That activity is unknown.");
  if (activity.phase !== "interrupted") {
    return resumeRejection("activity_not_interrupted", "There is nothing to pick back up.");
  }
  const controlsParticipant = activity.actorIds.some((actorId) =>
    command.principal.controlledActorIds.includes(actorId),
  );
  if (
    command.principal.kind !== "system" &&
    command.principal.kind !== "storyteller" &&
    !controlsParticipant
  ) {
    return resumeRejection("unauthorized_actor", "You cannot resume that for them.");
  }

  const resumedAt = view.storySecond;
  const totalSeconds =
    activity.startedAt !== undefined && activity.expectedCompleteAt !== undefined
      ? activity.expectedCompleteAt - activity.startedAt
      : 0;
  const remainingSeconds =
    totalSeconds > 0
      ? Math.max(
          1,
          Math.ceil((totalSeconds * (1_000_000 - activity.progressFixedPoint)) / 1_000_000),
        )
      : 1;
  const newExpectedCompleteAt = resumedAt + remainingSeconds;

  const resumedEvent = activityResumedEventSchema.parse({
    id: composeSimulationId("event", [view.branchId, command.id, "activity-resumed"]),
    worldId: view.worldId,
    branchId: view.branchId,
    sequence: view.headSequence + 1,
    storySecond: resumedAt,
    type: "activity_resumed",
    schemaVersion: 1,
    rulesetVersion: view.rulesetVersion,
    commandId: command.id,
    correlationId: command.correlationId,
    actorIds: activity.actorIds,
    entityIds: sortedUnique([activity.id, activity.zoneId, ...activity.actorIds]),
    ...(view.zoneLocationId ? { locationId: view.zoneLocationId } : {}),
    recordedAtWallClock: command.submittedAtWallClock,
    payload: {
      activityInstanceId: activity.id,
      resumedAt,
      newExpectedCompleteAt,
    },
  });

  const uniquenessKey = activityCompletionResumeUniquenessKey(activity.id, resumedEvent.sequence);
  const templateId = composeSimulationId("template", [uniquenessKey]);
  const triggerEvent = triggerScheduledEventSchema.parse({
    id: composeSimulationId("event", [view.branchId, command.id, "completion-trigger"]),
    worldId: view.worldId,
    branchId: view.branchId,
    sequence: view.headSequence + 2,
    storySecond: resumedAt,
    type: "trigger_scheduled",
    schemaVersion: 1,
    rulesetVersion: view.rulesetVersion,
    derivationVersion: schedulerDerivationVersion,
    commandId: command.id,
    causationId: resumedEvent.id,
    correlationId: command.correlationId,
    actorIds: activity.actorIds,
    entityIds: [activity.id],
    recordedAtWallClock: command.submittedAtWallClock,
    payload: {
      kind: activityCompletionTriggerKind,
      triggerSchemaVersion: 1,
      dueStorySecond: newExpectedCompleteAt,
      priority: 0,
      uniquenessKey,
      command: {
        id: templateId,
        branchId: view.branchId,
        expectedVersion: 0,
        idempotencyKey: templateId,
        principal: { kind: "system", principalId: "sim-scheduler", controlledActorIds: [] },
        submittedAtWallClock: command.submittedAtWallClock,
        correlationId: command.correlationId,
        type: "complete_activity",
        schemaVersion: 1,
        payload: { activityInstanceId: activity.id },
      },
    },
  });

  const resumed = activityInstanceSchema.parse({
    ...activity,
    phase: "active",
    expectedCompleteAt: newExpectedCompleteAt,
    ...(totalSeconds > 0 ? { startedAt: newExpectedCompleteAt - totalSeconds } : {}),
  });
  return { ok: true, activity: resumed, events: [resumedEvent, triggerEvent] };
}
