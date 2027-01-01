import {
  activityCompletedEventSchema,
  activityInstanceSchema,
  type ActionResourceCost,
  type SimulationActionDefinition,
  type ActivityCompletedEvent,
  type ActivityInstance,
  type CompleteActivityCommand,
  type CompleteActivityRejectionCode,
} from "../../contracts/activities";
import { composeSimulationId } from "../../contracts/identity";
import type { BodyMeterState, BodySourceAppliedEvent } from "../../contracts/bodies";
import type { ItemConsumedEvent, SimulationMaterialItem } from "../../contracts/materials";
import type {
  ItemConditionSourceAppliedEvent,
  ItemConditionThresholdCrossedEvent,
} from "../../contracts/material-condition";
import type { TriggerScheduledEvent } from "../../contracts/scheduler";
import {
  buildConsumptionBodyEffects,
  buildItemConsumedEvent,
  resolveRootLocus,
  type ConsumptionBodyView,
} from "../materials";
import {
  buildUseConditionDeltas,
  type ItemConditionView,
  type UseConditionDeltaItem,
} from "../material-condition";
import { type ActivityBranchMeta, sortedUnique, compareStableText } from "./shared";

export interface CompleteActivityResolutionView extends ActivityBranchMeta {
  activity?: ActivityInstance;
  /** The activity zone's location, for the event envelope. */
  zoneLocationId?: string;
  /** Actors whose locus is the activity's zone at completion time. */
  coLocatedActorIds: readonly string[];
  noticeability?: SimulationActionDefinition["noticeability"];
  /** The captured action's resource costs, threaded from its definition. */
  resourceCosts?: readonly ActionResourceCost[];
  /** Raw item lookup for fire-time re-validation + consumption. Unused when `resourceCosts` is empty. */
  materialItemById?(itemId: string): SimulationMaterialItem | undefined;
  /** The consuming actor's body facts for the trailing effects; absent → zero body events. */
  bodyView?: ConsumptionBodyView;
  /** A `use`-disposition item's condition state, when it is condition-tracked. */
  itemConditionViewByItemId?(itemId: string): ItemConditionView | undefined;
}

interface CompleteRejection {
  ok: false;
  code: CompleteActivityRejectionCode;
  publicReason: string;
}

export interface CompleteResolution {
  ok: true;
  activity: ActivityInstance;
  events: [
    ActivityCompletedEvent,
    ...(
      | ItemConsumedEvent
      | BodySourceAppliedEvent
      | ItemConditionSourceAppliedEvent
      | ItemConditionThresholdCrossedEvent
      | TriggerScheduledEvent
    )[],
  ];
  /** The body meters written by consumed items' authored effects, if any. */
  meterUpdates: BodyMeterState[];
}

function completeRejection(code: CompleteActivityRejectionCode, publicReason: string): CompleteRejection {
  return { ok: false, code, publicReason };
}

/**
 * Pure fire-time completion resolver. Re-validates rather than trusting the
 * schedule, including every reserved item before spending the
 * `consume`-disposition ones: no legal command path can move a reserved item,
 * so a violation here is corruption, not a rejection.
 */
export function resolveCompleteActivity(
  view: CompleteActivityResolutionView,
  command: CompleteActivityCommand,
): CompleteRejection | CompleteResolution {
  if (command.branchId !== view.branchId) {
    return completeRejection("branch_mismatch", "That world branch is unavailable.");
  }
  if (command.principal.kind !== "system") {
    return completeRejection("unauthorized_principal", "Completions resolve mechanically, not by request.");
  }
  const activity = view.activity;
  if (!activity) return completeRejection("activity_not_found", "That activity is unknown.");
  if (activity.phase !== "active") {
    return completeRejection("activity_not_active", "That activity is no longer underway.");
  }
  // A legitimate race, not corruption: a completion trigger claimed into
  // `processing` by a scheduler worker can still be sitting in the
  // claim/dispatch gap when an interrupt-then-resume cycle lands on the SAME
  // activity. `resume` pushes `expectedCompleteAt` out and flips `phase`
  // back to `active`, exactly the state this function otherwise treats as
  // live — the `phase !== "active"` guard above cannot see the difference
  // between "genuinely active" and "active again after the schedule it was
  // claimed under was superseded". body-store.ts's collapse interrupt
  // widens its retirement sweep to catch that claimed row too (the
  // household restock precedent), but this re-validation is the defense
  // that holds even if some future interrupt site forgets to. Rather than
  // trust the schedule, fail closed: the resumed activity truly has not run
  // its course yet, so this is `completion_not_due`, not an invariant
  // violation. The fresh, correctly-versioned completion trigger the resume
  // armed is what actually fires later.
  if (activity.expectedCompleteAt !== undefined && view.storySecond < activity.expectedCompleteAt) {
    return completeRejection("completion_not_due", "That activity has not run its course.");
  }

  const completedAt = view.storySecond;
  const observerActorIds =
    (view.noticeability ?? "obvious") === "obvious"
      ? sortedUnique([...view.coLocatedActorIds, ...activity.actorIds])
      : [...activity.actorIds];

  // Fire-time re-validation: every reserved item must still be legally
  // in the activity's grasp. No legal command path can move a reserved item
  // (transfer/destroy/consume all reject item_reserved), so any failure here
  // is an engine invariant violation, not a rejection.
  const primaryActorId: string | undefined = activity.actorIds[0];
  const materialItemById = view.materialItemById ?? (() => undefined);
  const reservedItems = new Map<string, SimulationMaterialItem>();
  for (const itemId of activity.reservedItemIds) {
    const item = materialItemById(itemId);
    if (!item || item.locus.kind === "gone") {
      throw new Error(`Reserved item ${itemId} is missing or gone at completion of activity ${activity.id}`);
    }
    const root = resolveRootLocus(item.locus, materialItemById);
    const rootOk =
      (root.kind === "actor" && primaryActorId !== undefined && root.actorId === primaryActorId) ||
      (root.kind === "zone" && root.zoneId === activity.zoneId);
    if (!rootOk) {
      throw new Error(`Reserved item ${itemId} no longer root-locates with activity ${activity.id}`);
    }
    reservedItems.set(itemId, item);
  }

  // Match consume-disposition costs to reserved items by
  // materialKindKey, deterministically (lexicographic item id).
  const consumeCosts = [...(view.resourceCosts ?? [])]
    .filter((cost) => cost.disposition === "consume")
    .sort((a, b) => compareStableText(a.materialKindKey, b.materialKindKey));
  const reservedIdsSorted = [...activity.reservedItemIds].sort(compareStableText);
  const claimed = new Set<string>();
  const consumedIds: string[] = [];
  for (const cost of consumeCosts) {
    let taken = 0;
    for (const itemId of reservedIdsSorted) {
      if (taken >= cost.quantity) break;
      if (claimed.has(itemId)) continue;
      const item = reservedItems.get(itemId);
      if (!item || item.materialKindKey !== cost.materialKindKey) continue;
      claimed.add(itemId);
      consumedIds.push(itemId);
      taken += 1;
    }
    if (taken < cost.quantity) {
      throw new Error(
        `Activity ${activity.id} completed without enough reserved ${cost.materialKindKey} to consume`,
      );
    }
  }
  consumedIds.sort(compareStableText);

  // Match use-disposition costs carrying authored condition deltas to
  // reserved TRACKED items, the same deterministic materialKindKey matching
  // consume-costs use — but every matched item receives its deltas (use
  // items are never spent away, so there is no "claimed" defense needed
  // against consume-side double counting).
  const useCosts = [...(view.resourceCosts ?? [])]
    .filter((cost) => cost.disposition === "use" && cost.useConditionDeltas.length > 0)
    .sort((a, b) => compareStableText(a.materialKindKey, b.materialKindKey));
  const useConditionItems: UseConditionDeltaItem[] = [];
  if (useCosts.length > 0 && view.itemConditionViewByItemId) {
    const itemConditionViewByItemId = view.itemConditionViewByItemId;
    const useClaimed = new Set<string>();
    for (const cost of useCosts) {
      let taken = 0;
      for (const itemId of reservedIdsSorted) {
        if (taken >= cost.quantity) break;
        if (useClaimed.has(itemId)) continue;
        const item = reservedItems.get(itemId);
        if (!item || item.materialKindKey !== cost.materialKindKey) continue;
        useClaimed.add(itemId);
        taken += 1;
        if (!item.conditionTracked) continue;
        const condition = itemConditionViewByItemId(itemId);
        if (condition) useConditionItems.push({ itemId, condition, deltas: cost.useConditionDeltas });
      }
    }
  }

  const event = activityCompletedEventSchema.parse({
    id: composeSimulationId("event", [view.branchId, command.id, "activity-completed"]),
    worldId: view.worldId,
    branchId: view.branchId,
    sequence: view.headSequence + 1,
    storySecond: completedAt,
    type: "activity_completed",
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
      completedAt,
      observerActorIds,
      consumedItemIds: consumedIds,
    },
  });

  // One item_consumed per consumed item, each followed by its own trailing
  // body effects — causation-chained to THIS event, one running sequence
  // counter (the resolveBodyCollapse precedent).
  const trailing: (
    | ItemConsumedEvent
    | BodySourceAppliedEvent
    | ItemConditionSourceAppliedEvent
    | ItemConditionThresholdCrossedEvent
    | TriggerScheduledEvent
  )[] = [];
  const meterUpdates: BodyMeterState[] = [];
  let nextSequence = event.sequence + 1;
  if (primaryActorId !== undefined) {
    for (const itemId of consumedIds) {
      const item = reservedItems.get(itemId);
      if (!item) throw new Error(`Consumed item ${itemId} vanished from the material view mid-resolution`);
      const againstOwnership = item.ownerActorId !== null && item.ownerActorId !== primaryActorId;
      const consumedEvent = buildItemConsumedEvent({
        worldId: view.worldId,
        branchId: view.branchId,
        rulesetVersion: view.rulesetVersion,
        storySecond: view.storySecond,
        sequence: nextSequence,
        command,
        actorId: primaryActorId,
        itemId,
        fromLocus: item.locus,
        againstOwnership,
        causationId: event.id,
        ...(view.zoneLocationId ? { locationId: view.zoneLocationId } : {}),
      });
      trailing.push(consumedEvent);
      nextSequence = consumedEvent.sequence + 1;

      const bodyResult = buildConsumptionBodyEffects({
        view,
        command,
        actorId: primaryActorId,
        consumptionEffects: item.consumptionEffects ?? [],
        causationEventId: consumedEvent.id,
        startSequence: nextSequence,
        bodyView: view.bodyView,
      });
      trailing.push(...bodyResult.events);
      meterUpdates.push(...bodyResult.meterUpdates);
      nextSequence = bodyResult.nextSequence;
    }
  }

  // Use-delta events join the events train after consumption events,
  // causation-chained to the activity_completed event itself (there is no
  // per-item intermediate event the way item_consumed is for consumption).
  if (useConditionItems.length > 0) {
    const useResult = buildUseConditionDeltas({
      view,
      command,
      items: useConditionItems,
      causationEventId: event.id,
      startSequence: nextSequence,
      coLocatedActorIds: view.coLocatedActorIds,
    });
    trailing.push(...useResult.events);
    nextSequence = useResult.nextSequence;
  }

  const completed = activityInstanceSchema.parse({
    ...activity,
    phase: "completed",
    progressFixedPoint: 1_000_000,
  });

  return { ok: true, activity: completed, events: [event, ...trailing], meterUpdates };
}
