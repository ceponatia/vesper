import {
  activityClaimsConflict,
  activityInstanceSchema,
  activityStartedEventSchema,
  type ActionResourceCost,
  type SimulationActionDefinition,
  type ActivityClaim,
  type ActivityInstance,
  type ActivityStartedEvent,
  type StartActivityCommand,
  type StartActivityRejectionCode,
} from "../../contracts/activities";
import { composeSimulationId } from "../../contracts/identity";
import type { SimulationMaterialItem } from "../../contracts/materials";
import {
  activityCompletionTriggerKind,
  schedulerDerivationVersion,
  triggerScheduledEventSchema,
  type TriggerScheduledEvent,
} from "../../contracts/scheduler";
import type { PhysicalLocus } from "../../contracts/space";
import { resolveRootLocus } from "../materials";
import {
  type ActivityBranchMeta,
  compareStableText,
  deriveActivityId,
  sortedUnique,
  activityCompletionUniquenessKey,
} from "./shared";

export interface StartActivityResolutionView extends ActivityBranchMeta {
  actorExists: boolean;
  /** The actor's current locus; every registered actor has exactly one. */
  locus?: PhysicalLocus;
  /** The actor's current zone facts when the locus is an at-locus. */
  actorZone?: { id: string; kind: string; locationId: string };
  definition?: SimulationActionDefinition;
  /** Claims the actor already holds across claim-holding activities. */
  heldClaims: readonly ActivityClaim[];
  /** Actors whose locus is the same zone, excluding the acting actor. */
  coLocatedActorIds: readonly string[];
  /**
   * E5.5 slice 2 (ruling 16): whether the target has granted consent coverage
   * for this action's `consent_covered` scope — pre-resolved by the store from
   * the (target → actor) directional ledger slice, exactly like
   * `heldClaims`/`coLocatedActorIds` are already pre-resolved facts rather
   * than live queries. Unused when the definition has no `consent_covered`
   * precondition.
   */
  consentCovered?: boolean;
  /**
   * Resource-cost eligibility: every extant item id potentially in play
   * for this start (the store may narrow to the definition's requested
   * material kinds, or hand over the whole branch — the resolver still
   * filters by kind, reservation, and root). Unused when the definition has
   * no `resourceCosts`.
   */
  materialItemIds?: readonly string[];
  materialItemById?(itemId: string): SimulationMaterialItem | undefined;
  /** The live activity reserving one item, or null (mirrors `MaterialResolutionView`). */
  reservingActivityId?(itemId: string): string | null;
}

interface StartRejection {
  ok: false;
  code: StartActivityRejectionCode;
  publicReason: string;
}

export interface StartResolution {
  ok: true;
  activity: ActivityInstance;
  events: [ActivityStartedEvent, TriggerScheduledEvent];
}

function startRejection(code: StartActivityRejectionCode, publicReason: string): StartRejection {
  return { ok: false, code, publicReason };
}

/**
 * Deterministic selection for one resource cost: eligible items are
 * extant, matching `materialKindKey`, not already reserved (by this cost's
 * own prior picks or any live activity), and root-locate at either the
 * starting actor (held/worn, or a container chain rooted there) or the
 * actor's own zone. Actor-rooted items sort before zone-rooted ones;
 * lexicographic item id breaks ties within each group. A shortfall is
 * reported, never partially satisfied.
 */
function selectResourceItems(input: {
  cost: ActionResourceCost;
  candidateIds: readonly string[];
  itemById: (itemId: string) => SimulationMaterialItem | undefined;
  reservingActivityId: (itemId: string) => string | null;
  actorId: string;
  zoneId: string;
  alreadySelected: ReadonlySet<string>;
}): { ok: true; selected: string[] } | { ok: false } {
  const actorRooted: string[] = [];
  const zoneRooted: string[] = [];
  for (const itemId of input.candidateIds) {
    if (input.alreadySelected.has(itemId)) continue;
    const item = input.itemById(itemId);
    if (!item || item.locus.kind === "gone") continue;
    if (item.materialKindKey !== input.cost.materialKindKey) continue;
    if (input.reservingActivityId(itemId) !== null) continue;
    const root = resolveRootLocus(item.locus, input.itemById);
    if (root.kind === "actor" && root.actorId === input.actorId) {
      actorRooted.push(itemId);
    } else if (root.kind === "zone" && root.zoneId === input.zoneId) {
      zoneRooted.push(itemId);
    }
  }
  actorRooted.sort(compareStableText);
  zoneRooted.sort(compareStableText);
  const ordered = [...actorRooted, ...zoneRooted];
  if (ordered.length < input.cost.quantity) return { ok: false };
  return { ok: true, selected: ordered.slice(0, input.cost.quantity) };
}

/** Pure StartActivity resolver over a lock-consistent authority view. */
export function resolveStartActivity(
  view: StartActivityResolutionView,
  command: StartActivityCommand,
): StartRejection | StartResolution {
  if (command.branchId !== view.branchId) {
    return startRejection("branch_mismatch", "That world branch is unavailable.");
  }
  if (!view.actorExists) return startRejection("actor_not_found", "That actor is unavailable.");
  if (!command.principal.controlledActorIds.includes(command.payload.actorId)) {
    return startRejection("unauthorized_actor", "You cannot direct that actor.");
  }
  const definition = view.definition;
  if (!definition) return startRejection("action_not_found", "That action is unknown here.");
  if (!definition.controllerKinds.includes(command.principal.kind)) {
    return startRejection("unauthorized_controller", "That action is not available to you.");
  }
  const locus = view.locus;
  if (!locus) throw new Error(`Actor ${command.payload.actorId} has no physical locus`);
  if (locus.kind === "in_transit") {
    return startRejection("actor_in_transit", "They cannot do that while traveling.");
  }
  const zone = view.actorZone;
  if (!zone || zone.id !== locus.zoneId) {
    throw new Error("Start-activity view zone facts do not match the actor locus");
  }
  for (const precondition of definition.preconditions) {
    if (precondition.kind === "at_zone_kind" && zone.kind !== precondition.zoneKind) {
      return startRejection("precondition_failed", "This is not the place for that.");
    }
    if (precondition.kind === "consent_covered") {
      const targetActorId = command.payload.targetActorId;
      if (targetActorId === undefined) {
        return startRejection("target_actor_required", "This needs someone else's say-so.");
      }
      if (!view.coLocatedActorIds.includes(targetActorId)) {
        return startRejection("target_not_co_located", "They are not here for that.");
      }
      if (!view.consentCovered) {
        return startRejection("consent_required", "That has not been agreed to.");
      }
    }
  }
  if (activityClaimsConflict(view.heldClaims, definition.requiredClaims)) {
    return startRejection("claim_conflict", "They are already occupied.");
  }

  // Select and reserve concrete items for every resource cost.
  const materialItemIds = view.materialItemIds ?? [];
  const materialItemById = view.materialItemById ?? (() => undefined);
  const reservingActivityId = view.reservingActivityId ?? (() => null);
  const selectedItemIds = new Set<string>();
  for (const cost of definition.resourceCosts) {
    const selection = selectResourceItems({
      cost,
      candidateIds: materialItemIds,
      itemById: materialItemById,
      reservingActivityId,
      actorId: command.payload.actorId,
      zoneId: zone.id,
      alreadySelected: selectedItemIds,
    });
    if (!selection.ok) {
      return startRejection(
        "material_unavailable",
        `There is not enough ${cost.materialKindKey} within reach.`,
      );
    }
    for (const itemId of selection.selected) selectedItemIds.add(itemId);
  }
  const reservedItemIds = [...selectedItemIds].sort(compareStableText);

  const activityId = deriveActivityId(view.branchId, command.id);
  const actorId = command.payload.actorId;
  const startedAt = view.storySecond;
  const expectedCompleteAt = startedAt + definition.duration.seconds;
  const observerActorIds =
    definition.noticeability === "obvious"
      ? sortedUnique([...view.coLocatedActorIds, actorId])
      : [actorId];

  // E5.5 slice 2: capture the consent grant that let this start pass — the
  // precondition loop above already guaranteed `targetActorId` is defined and
  // coverage held whenever a `consent_covered` precondition is present.
  // `.find()` is safe because `simulationActionDefinitionSchema` rejects any
  // definition with more than one `consent_covered` precondition — one scope
  // per action, by construction.
  const consentPrecondition = definition.preconditions.find(
    (precondition) => precondition.kind === "consent_covered",
  );
  const consentGrant =
    consentPrecondition && command.payload.targetActorId !== undefined
      ? {
          granterActorId: command.payload.targetActorId,
          granteeActorId: actorId,
          scopeKey: consentPrecondition.scopeKey,
        }
      : undefined;

  const startedEvent = activityStartedEventSchema.parse({
    id: composeSimulationId("event", [view.branchId, command.id, "activity-started"]),
    worldId: view.worldId,
    branchId: view.branchId,
    sequence: view.headSequence + 1,
    storySecond: startedAt,
    type: "activity_started",
    schemaVersion: 1,
    rulesetVersion: view.rulesetVersion,
    commandId: command.id,
    correlationId: command.correlationId,
    actorIds: [actorId],
    entityIds: sortedUnique([actorId, activityId, zone.id]),
    locationId: zone.locationId,
    recordedAtWallClock: command.submittedAtWallClock,
    payload: {
      activityInstanceId: activityId,
      actionDefinitionId: definition.id,
      actionVersion: definition.version,
      zoneId: zone.id,
      startedAt,
      expectedCompleteAt,
      claims: definition.requiredClaims,
      observerActorIds,
      reservedItemIds,
      ...(consentGrant ? { consentGrant } : {}),
    },
  });

  const templateId = composeSimulationId("template", [activityId]);
  const triggerEvent = triggerScheduledEventSchema.parse({
    id: composeSimulationId("event", [view.branchId, command.id, "completion-trigger"]),
    worldId: view.worldId,
    branchId: view.branchId,
    sequence: view.headSequence + 2,
    storySecond: startedAt,
    type: "trigger_scheduled",
    schemaVersion: 1,
    rulesetVersion: view.rulesetVersion,
    derivationVersion: schedulerDerivationVersion,
    commandId: command.id,
    causationId: startedEvent.id,
    correlationId: command.correlationId,
    actorIds: [actorId],
    entityIds: [activityId],
    recordedAtWallClock: command.submittedAtWallClock,
    payload: {
      kind: activityCompletionTriggerKind,
      triggerSchemaVersion: 1,
      dueStorySecond: expectedCompleteAt,
      priority: 0,
      uniquenessKey: activityCompletionUniquenessKey(activityId),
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
        payload: { activityInstanceId: activityId },
      },
    },
  });

  const activity = activityInstanceSchema.parse({
    id: activityId,
    actionDefinitionId: definition.id,
    actionVersion: definition.version,
    actorIds: [actorId],
    zoneId: zone.id,
    phase: "active",
    startedAt,
    expectedCompleteAt,
    progressFixedPoint: 0,
    claims: definition.requiredClaims,
    reservedItemIds,
    sourceCommandId: command.id,
  });

  return { ok: true, activity, events: [startedEvent, triggerEvent] };
}
