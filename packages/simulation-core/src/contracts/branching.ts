import { z } from "zod";
import {
  activityCancelledEventSchema,
  activityCompletedEventSchema,
  activityFailedEventSchema,
  activityInterruptedEventSchema,
  activityResumedEventSchema,
  activityStartedEventSchema,
  type CancelActivityCommand,
  type CancelActivityCommandResult,
  type CompleteActivityCommand,
  type CompleteActivityCommandResult,
  type ResumeActivityCommand,
  type ResumeActivityCommandResult,
  type StartActivityCommand,
  type StartActivityCommandResult,
} from "./activities";
import {
  commitmentCreatedEventSchema,
  commitmentKeptEventSchema,
  commitmentLateEventSchema,
  commitmentMissedEventSchema,
  pressureRaisedEventSchema,
  type CreateCommitmentCommand,
  type CreateCommitmentCommandResult,
  type RaisePressureCommand,
  type RaisePressureCommandResult,
  type ResolveCommitmentDeadlineCommand,
  type ResolveCommitmentDeadlineCommandResult,
} from "./commitments";
import {
  engagementEndedEventSchema,
  engagementInterruptedEventSchema,
  engagementOpenedEventSchema,
  engagementWindingDownEventSchema,
  pressureAcknowledgedEventSchema,
  type AcknowledgePressureCommand,
  type AcknowledgePressureCommandResult,
  type EndEngagementCommand,
  type EndEngagementCommandResult,
  type OpenEngagementCommand,
  type OpenEngagementCommandResult,
} from "./engagements";
import {
  bodyCollapsedEventSchema,
  bodyConditionAppliedEventSchema,
  bodyConditionEndedEventSchema,
  bodyInitializedEventSchema,
  bodyModifierAppliedEventSchema,
  bodySourceAppliedEventSchema,
  bodyThresholdCrossedEventSchema,
  type ApplyBodyConditionCommand,
  type ApplyBodyConditionCommandResult,
  type ApplyBodyModifierCommand,
  type ApplyBodyModifierCommandResult,
  type ApplyBodySourceCommand,
  type ApplyBodySourceCommandResult,
  type EndBodyConditionCommand,
  type EndBodyConditionCommandResult,
  type InitializeActorBodyCommand,
  type InitializeActorBodyCommandResult,
  type ResolveBodyCollapseCommand,
  type ResolveBodyCollapseCommandResult,
  type ResolveBodyThresholdCommand,
  type ResolveBodyThresholdCommandResult,
} from "./bodies";
import {
  storytellerRelocationEventSchema,
  zoneEnteredEventSchema,
  type AttemptEntryCommand,
  type AttemptEntryCommandResult,
  type StorytellerRelocateActorCommand,
  type StorytellerRelocateActorCommandResult,
} from "./access";
import {
  speechActDeliveredEventSchema,
  type ConfirmNarratorResultCommand,
  type ConfirmNarratorResultCommandResult,
} from "./narrative";
import {
  disclosureMadeEventSchema,
  type MakeDisclosureCommand,
  type MakeDisclosureCommandResult,
} from "./knowledge";
import {
  softCanonDemotedEventSchema,
  softCanonPromotedEventSchema,
  softCanonRecordedEventSchema,
  type DemoteSoftCanonCommand,
  type DemoteSoftCanonCommandResult,
} from "./soft-canon";
import {
  garmentOperationAppliedEventSchema,
  type ApplyGarmentOperationCommand,
  type ApplyGarmentOperationCommandResult,
} from "./garments";
import { commandPrincipalSchema, createEventEnvelopeSchema, principalKindSchema } from "./envelopes";
import {
  branchHeadSequenceSchema,
  branchSequenceSchema,
  branchVersionSchema,
  commandIdSchema,
  composeSimulationId,
  eventIdSchema,
  itemIdSchema,
  principalIdSchema,
  rulesetVersionSchema,
  snapshotIdSchema,
  storySecondSchema,
  triggerIdSchema,
  worldBranchIdSchema,
  worldCharacterIdSchema,
  worldIdSchema,
} from "./identity";
import {
  itemConsumedEventSchema,
  itemDestroyedEventSchema,
  itemLocusSchema,
  itemOwnershipSetEventSchema,
  itemTransferredEventSchema,
  materialsProjectionSchema,
  simulationMaterialActorSchema,
  type ConsumeItemCommand,
  type ConsumeItemCommandResult,
  type DestroyItemCommand,
  type DestroyItemCommandResult,
  type SetItemOwnershipCommand,
  type SetItemOwnershipCommandResult,
  type TransferItemCommand,
  type TransferItemCommandResult,
} from "./materials";
import {
  itemConditionInitializedEventSchema,
  itemConditionModifierAppliedEventSchema,
  itemConditionModifierEndedEventSchema,
  itemConditionSourceAppliedEventSchema,
  itemConditionThresholdCrossedEventSchema,
  type ApplyItemConditionSourceCommand,
  type ApplyItemConditionSourceCommandResult,
  type ResolveItemConditionThresholdCommand,
  type ResolveItemConditionThresholdCommandResult,
} from "./material-condition";
import {
  householdCreatedEventSchema,
  householdMembershipSetEventSchema,
  householdRestockDeferredEventSchema,
  householdRestockFulfilledEventSchema,
  householdRestockRoutineConfiguredEventSchema,
  itemInstantiatedFromPromotionEventSchema,
  materialLotAdjustedEventSchema,
  materialLotInitializedEventSchema,
  materialLotTransferredEventSchema,
  meansBandSetEventSchema,
  type AdjustMaterialLotCommand,
  type AdjustMaterialLotCommandResult,
  type ConfigureRestockRoutineCommand,
  type ConfigureRestockRoutineCommandResult,
  type CreateHouseholdCommand,
  type CreateHouseholdCommandResult,
  type PromoteItemFromStockCommand,
  type PromoteItemFromStockCommandResult,
  type RunHouseholdRestockCommand,
  type RunHouseholdRestockCommandResult,
  type SetHouseholdMembershipCommand,
  type SetHouseholdMembershipCommandResult,
  type SetMeansBandCommand,
  type SetMeansBandCommandResult,
  type TransferLotQuantityCommand,
  type TransferLotQuantityCommandResult,
} from "./households";
import {
  cohortAdjustedEventSchema,
  cohortCreatedEventSchema,
  type AdjustCohortCommand,
  type AdjustCohortCommandResult,
  type CreateCohortCommand,
  type CreateCohortCommandResult,
} from "./cohorts";
import {
  actorLodAssignedEventSchema,
  type AssignActorLodCommand,
  type AssignActorLodCommandResult,
} from "./lod";
import {
  actorMaterializedFromAggregateEventSchema,
  type PromoteActorFromCohortCommand,
  type PromoteActorFromCohortCommandResult,
} from "./promotion";
import {
  routinePolicyResolvedEventSchema,
  type RunRoutinePolicyCommand,
  type RunRoutinePolicyCommandResult,
} from "./routine";
import {
  triggerScheduledEventSchema,
  type ScheduleTransferTriggerCommand,
  type ScheduleTriggerCommandResult,
} from "./scheduler";
import {
  consentEscalationResolvedEventSchema,
  relationshipChangeRecordedEventSchema,
  relationshipEntryAuthoredEventSchema,
  type AttemptConsentEscalationCommand,
  type AttemptConsentEscalationCommandResult,
  type RecordRelationshipChangeCommand,
  type RecordRelationshipChangeCommandResult,
  type RecordRelationshipEntryCommand,
  type RecordRelationshipEntryCommandResult,
} from "./social";
import {
  actorArrivedEventSchema,
  actorDepartedEventSchema,
  journeyAbandonedEventSchema,
  journeyDelayedEventSchema,
  journeyInterruptedEventSchema,
  journeyPlannedEventSchema,
  type ArriveJourneyCommand,
  type ArriveJourneyCommandResult,
  type MoveActorCommand,
  type MoveActorCommandResult,
  type MoveTogetherCommand,
  type MoveTogetherCommandResult,
} from "./space";

/**
 * An explicit player import is an authoring change at one branch boundary.
 * Full authored data stays in the app's immutable, branch-scoped revision row
 * at this sequence. The actor's name is the only field in the core projection.
 */
export const worldCharacterProfileImportedEventSchema = createEventEnvelopeSchema(
  "world_character_profile_imported",
  1,
  z.strictObject({
    actorId: worldCharacterIdSchema,
    previousName: simulationMaterialActorSchema.shape.name,
    name: simulationMaterialActorSchema.shape.name,
    /** Secondary members migrated from a chat roster have no simulated actor. */
    rosterOnly: z.literal(true).optional(),
  }),
);

/**
 * Every event family a branch's ordered stream can contain. Branch-scoped
 * reads and replay parse rows through this union rather than assuming one
 * family, so adding an event type is a contract edit, not a read-path hunt.
 */
export const simulationBranchEventSchema = z.discriminatedUnion("type", [
  itemTransferredEventSchema,
  itemDestroyedEventSchema,
  itemConsumedEventSchema,
  itemOwnershipSetEventSchema,
  triggerScheduledEventSchema,
  journeyPlannedEventSchema,
  actorDepartedEventSchema,
  journeyDelayedEventSchema,
  journeyInterruptedEventSchema,
  actorArrivedEventSchema,
  journeyAbandonedEventSchema,
  activityStartedEventSchema,
  activityCompletedEventSchema,
  activityCancelledEventSchema,
  activityFailedEventSchema,
  activityInterruptedEventSchema,
  activityResumedEventSchema,
  commitmentCreatedEventSchema,
  pressureRaisedEventSchema,
  commitmentKeptEventSchema,
  commitmentLateEventSchema,
  commitmentMissedEventSchema,
  engagementOpenedEventSchema,
  engagementEndedEventSchema,
  engagementInterruptedEventSchema,
  engagementWindingDownEventSchema,
  zoneEnteredEventSchema,
  storytellerRelocationEventSchema,
  speechActDeliveredEventSchema,
  disclosureMadeEventSchema,
  softCanonRecordedEventSchema,
  softCanonPromotedEventSchema,
  softCanonDemotedEventSchema,
  bodyInitializedEventSchema,
  bodySourceAppliedEventSchema,
  bodyModifierAppliedEventSchema,
  bodyConditionAppliedEventSchema,
  bodyConditionEndedEventSchema,
  bodyThresholdCrossedEventSchema,
  bodyCollapsedEventSchema,
  itemConditionInitializedEventSchema,
  itemConditionSourceAppliedEventSchema,
  itemConditionModifierAppliedEventSchema,
  itemConditionModifierEndedEventSchema,
  itemConditionThresholdCrossedEventSchema,
  garmentOperationAppliedEventSchema,
  householdCreatedEventSchema,
  householdMembershipSetEventSchema,
  materialLotInitializedEventSchema,
  materialLotAdjustedEventSchema,
  materialLotTransferredEventSchema,
  meansBandSetEventSchema,
  householdRestockRoutineConfiguredEventSchema,
  itemInstantiatedFromPromotionEventSchema,
  householdRestockFulfilledEventSchema,
  householdRestockDeferredEventSchema,
  relationshipEntryAuthoredEventSchema,
  relationshipChangeRecordedEventSchema,
  consentEscalationResolvedEventSchema,
  pressureAcknowledgedEventSchema,
  actorLodAssignedEventSchema,
  routinePolicyResolvedEventSchema,
  cohortCreatedEventSchema,
  cohortAdjustedEventSchema,
  actorMaterializedFromAggregateEventSchema,
  worldCharacterProfileImportedEventSchema,
]);

export type SimulationBranchEvent = z.infer<typeof simulationBranchEventSchema>;

/** The material family (E5.3). Replay folds these into the materials projection. */
const materialEventTypeList = [
  "item_transferred",
  "item_destroyed",
  "item_consumed",
  "item_ownership_set",
] as const;
export type MaterialEventType = (typeof materialEventTypeList)[number];
export type SimulationMaterialEvent = Extract<SimulationBranchEvent, { type: MaterialEventType }>;
export const materialEventTypes: ReadonlySet<string> = new Set(materialEventTypeList);

export function isMaterialEvent(event: SimulationBranchEvent): event is SimulationMaterialEvent {
  return materialEventTypes.has(event.type);
}

/** The movement family (E3.1). Replay treats these as space-projection events. */
const movementEventTypeList = [
  "journey_planned",
  "actor_departed",
  "journey_delayed",
  "journey_interrupted",
  "actor_arrived",
  "journey_abandoned",
] as const;
export type MovementEventType = (typeof movementEventTypeList)[number];
export type SimulationMovementEvent = Extract<SimulationBranchEvent, { type: MovementEventType }>;
export const movementEventTypes: ReadonlySet<string> = new Set(movementEventTypeList);

export function isMovementEvent(event: SimulationBranchEvent): event is SimulationMovementEvent {
  return movementEventTypes.has(event.type);
}

/** The activity family (E3.2). Replay treats these as activities-projection events. */
const activityEventTypeList = [
  "activity_started",
  "activity_completed",
  "activity_cancelled",
  "activity_failed",
  "activity_interrupted",
  "activity_resumed",
] as const;
export type ActivityEventType = (typeof activityEventTypeList)[number];
export type SimulationActivityEvent = Extract<SimulationBranchEvent, { type: ActivityEventType }>;
export const activityEventTypes: ReadonlySet<string> = new Set(activityEventTypeList);

export function isActivityEvent(event: SimulationBranchEvent): event is SimulationActivityEvent {
  return activityEventTypes.has(event.type);
}

/** The commitment family (E3.3). Replay treats these as commitments-projection events. */
const commitmentEventTypeList = [
  "commitment_created",
  "pressure_raised",
  "commitment_kept",
  "commitment_late",
  "commitment_missed",
] as const;
export type CommitmentEventType = (typeof commitmentEventTypeList)[number];
export type SimulationCommitmentEvent = Extract<SimulationBranchEvent, { type: CommitmentEventType }>;
export const commitmentEventTypes: ReadonlySet<string> = new Set(commitmentEventTypeList);

export function isCommitmentEvent(event: SimulationBranchEvent): event is SimulationCommitmentEvent {
  return commitmentEventTypes.has(event.type);
}

/**
 * The engagement family (E3.4). Replay treats these as engagements-projection
 * events. `pressure_acknowledged` (E5.5 slice 3) joined this list on
 * verification, not by construction — Stage A of E5.5 slice 3 flagged its
 * absence as an open store-layer question (does fork parity for a forked
 * engagement's `updatedSequence` need this membership?); verified yes:
 * `branch-store.ts`'s `forkBranch` stamps each forked engagement row's
 * `updatedSequence` from the LATEST event in this list touching that
 * engagement id, and `pressure_acknowledged` genuinely changes engagement
 * state (`acknowledgedPressureIds`) — omitting it would silently
 * under-stamp `updatedSequence` whenever acknowledgment is the most recent
 * touch, the same "last touched" bookkeeping `audit-store.ts` already relies
 * on for items. `isEngagementEvent`/`SimulationEngagementEvent` have exactly
 * one real consumer (`branch-store.ts`'s fork materialization) as of this
 * writing, so widening this list has no other blast radius.
 */
const engagementEventTypeList = [
  "engagement_opened",
  "engagement_ended",
  "engagement_interrupted",
  "engagement_winding_down",
  "pressure_acknowledged",
] as const;
export type EngagementEventType = (typeof engagementEventTypeList)[number];
export type SimulationEngagementEvent = Extract<SimulationBranchEvent, { type: EngagementEventType }>;
export const engagementEventTypes: ReadonlySet<string> = new Set(engagementEventTypeList);

export function isEngagementEvent(event: SimulationBranchEvent): event is SimulationEngagementEvent {
  return engagementEventTypes.has(event.type);
}

/** The knowledge family (E4.2). Replay treats these as knowledge-projection events. */
const knowledgeEventTypeList = ["disclosure_made"] as const;
export type KnowledgeEventType = (typeof knowledgeEventTypeList)[number];
export type SimulationKnowledgeEvent = Extract<SimulationBranchEvent, { type: KnowledgeEventType }>;
export const knowledgeEventTypes: ReadonlySet<string> = new Set(knowledgeEventTypeList);

export function isKnowledgeEvent(event: SimulationBranchEvent): event is SimulationKnowledgeEvent {
  return knowledgeEventTypes.has(event.type);
}

/** The soft-canon family (E4.3). Replay treats these as soft-canon-projection events. */
const softCanonEventTypeList = [
  "soft_canon_recorded",
  "soft_canon_promoted",
  "soft_canon_demoted",
] as const;
export type SoftCanonEventType = (typeof softCanonEventTypeList)[number];
export type SimulationSoftCanonEvent = Extract<SimulationBranchEvent, { type: SoftCanonEventType }>;
export const softCanonEventTypes: ReadonlySet<string> = new Set(softCanonEventTypeList);

export function isSoftCanonEvent(event: SimulationBranchEvent): event is SimulationSoftCanonEvent {
  return softCanonEventTypes.has(event.type);
}

/** The body family (E5.1). Replay treats these as bodies-projection events. */
const bodyEventTypeList = [
  "body_initialized",
  "body_source_applied",
  "body_modifier_applied",
  "body_condition_applied",
  "body_condition_ended",
  "body_threshold_crossed",
  "body_collapsed",
] as const;
export type BodyEventType = (typeof bodyEventTypeList)[number];
export type SimulationBodyEvent = Extract<SimulationBranchEvent, { type: BodyEventType }>;
export const bodyEventTypes: ReadonlySet<string> = new Set(bodyEventTypeList);

export function isBodyEvent(event: SimulationBranchEvent): event is SimulationBodyEvent {
  return bodyEventTypes.has(event.type);
}

/**
 * The item-condition family (E5.3 slice 3). A parallel family rather than
 * folded into `materialEventTypeList`: fork replay wants its own fold (item
 * condition state is its own projection, not the materials one), exactly the
 * reason the body family got its own list.
 */
const itemConditionEventTypeList = [
  "item_condition_initialized",
  "item_condition_source_applied",
  "item_condition_modifier_applied",
  "item_condition_modifier_ended",
  "item_condition_threshold_crossed",
] as const;
export type ItemConditionEventType = (typeof itemConditionEventTypeList)[number];
export type SimulationItemConditionEvent = Extract<
  SimulationBranchEvent,
  { type: ItemConditionEventType }
>;
export const itemConditionEventTypes: ReadonlySet<string> = new Set(itemConditionEventTypeList);

export function isItemConditionEvent(
  event: SimulationBranchEvent,
): event is SimulationItemConditionEvent {
  return itemConditionEventTypes.has(event.type);
}

/**
 * The garment family (#296). One member today, and a family rather than a
 * membership in `materialEventTypeList` for the same reason item condition is
 * one: `sim_item_garment_state` is its own projection with its own fold, so
 * fork replay materializes it from its own `replayItemGarmentStateHistory`
 * rather than from the materials projection. The list exists so the fork's
 * per-item `updated_sequence` stamping reads membership from the contract
 * instead of matching a string literal in the store.
 */
const itemGarmentEventTypeList = ["garment_operation_applied"] as const;
export type ItemGarmentEventType = (typeof itemGarmentEventTypeList)[number];
export type SimulationItemGarmentEvent = Extract<SimulationBranchEvent, { type: ItemGarmentEventType }>;
export const itemGarmentEventTypes: ReadonlySet<string> = new Set(itemGarmentEventTypeList);

export function isItemGarmentEvent(
  event: SimulationBranchEvent,
): event is SimulationItemGarmentEvent {
  return itemGarmentEventTypes.has(event.type);
}

/**
 * The household family (E5.4): households, membership, fungible material
 * lots, means bands, restock routines, and promotion. All row kinds fold from
 * ONE projection (`HouseholdsProjection`), so unlike bodies/item-condition
 * this single list spans several store-layer tables — fork replay still scans
 * `inherited` per row kind (a lot touch names a locus, not a single scalar
 * id), not through this predicate alone. `item_instantiated_from_promotion`
 * is the one member also handled by `lib/simulation/materials.ts` (it creates
 * a `sim_items` row) — it is still listed here because the households
 * projection itself does not fold it (promotion mutates lots via its own
 * `material_lot_adjusted` companion event, already covered above).
 */
const householdEventTypeList = [
  "household_created",
  "household_membership_set",
  "material_lot_initialized",
  "material_lot_adjusted",
  "material_lot_transferred",
  "means_band_set",
  "household_restock_routine_configured",
  "item_instantiated_from_promotion",
  "household_restock_fulfilled",
  "household_restock_deferred",
] as const;
export type HouseholdEventType = (typeof householdEventTypeList)[number];
export type SimulationHouseholdEvent = Extract<SimulationBranchEvent, { type: HouseholdEventType }>;
export const householdEventTypes: ReadonlySet<string> = new Set(householdEventTypeList);

export function isHouseholdEvent(event: SimulationBranchEvent): event is SimulationHouseholdEvent {
  return householdEventTypes.has(event.type);
}

/**
 * The relationship-ledger family (E5.5):
 * `relationship_entry_authored`/`relationship_change_recorded` (derived-and-
 * authored ledger entries, Slice 1) and `consent_escalation_resolved`
 * (Slice 3 — its accept/decline outcome folds into a `permission_granted`/
 * `consent_declined` ledger entry same as any other consent-scoped write).
 * `pressure_acknowledged` (also Slice 3) is deliberately NOT a member of this
 * family — acknowledgment produces no ledger entry at all: it is a pure
 * engagements/commitments cross-domain fact, folded by those two projections
 * directly, never by the relationship ledger.
 */
const relationshipEventTypeList = [
  "relationship_entry_authored",
  "relationship_change_recorded",
  "consent_escalation_resolved",
] as const;
export type RelationshipEventType = (typeof relationshipEventTypeList)[number];
export type SimulationRelationshipEvent = Extract<SimulationBranchEvent, { type: RelationshipEventType }>;
export const relationshipEventTypes: ReadonlySet<string> = new Set(relationshipEventTypeList);

export function isRelationshipEvent(event: SimulationBranchEvent): event is SimulationRelationshipEvent {
  return relationshipEventTypes.has(event.type);
}

/** Access-family locus changes (E3.5): applied by the space projection. */
const accessEventTypeList = ["zone_entered", "storyteller_relocation"] as const;
export type AccessEventType = (typeof accessEventTypeList)[number];
export type SimulationAccessEvent = Extract<SimulationBranchEvent, { type: AccessEventType }>;
export const accessEventTypes: ReadonlySet<string> = new Set(accessEventTypeList);

export function isAccessEvent(event: SimulationBranchEvent): event is SimulationAccessEvent {
  return accessEventTypes.has(event.type);
}

/** Union persisted in sim_commands; each family keeps its own result contract. */
export type SimulationCommandEnvelope =
  | TransferItemCommand
  | DestroyItemCommand
  | ConsumeItemCommand
  | SetItemOwnershipCommand
  | ScheduleTransferTriggerCommand
  | MoveActorCommand
  | MoveTogetherCommand
  | ArriveJourneyCommand
  | StartActivityCommand
  | CompleteActivityCommand
  | CancelActivityCommand
  | CreateCommitmentCommand
  | RaisePressureCommand
  | ResolveCommitmentDeadlineCommand
  | OpenEngagementCommand
  | EndEngagementCommand
  | AttemptEntryCommand
  | StorytellerRelocateActorCommand
  | ConfirmNarratorResultCommand
  | MakeDisclosureCommand
  | DemoteSoftCanonCommand
  | InitializeActorBodyCommand
  | ApplyBodySourceCommand
  | ApplyBodyModifierCommand
  | ApplyBodyConditionCommand
  | EndBodyConditionCommand
  | ResolveBodyThresholdCommand
  | ResolveBodyCollapseCommand
  | ResumeActivityCommand
  | ApplyItemConditionSourceCommand
  | ResolveItemConditionThresholdCommand
  | ApplyGarmentOperationCommand
  | CreateHouseholdCommand
  | SetHouseholdMembershipCommand
  | AdjustMaterialLotCommand
  | TransferLotQuantityCommand
  | SetMeansBandCommand
  | ConfigureRestockRoutineCommand
  | PromoteItemFromStockCommand
  | RunHouseholdRestockCommand
  | RecordRelationshipEntryCommand
  | RecordRelationshipChangeCommand
  | AttemptConsentEscalationCommand
  | AcknowledgePressureCommand
  | AssignActorLodCommand
  | RunRoutinePolicyCommand
  | CreateCohortCommand
  | AdjustCohortCommand
  | PromoteActorFromCohortCommand;
export type SimulationCommandResultRecord =
  | TransferItemCommandResult
  | DestroyItemCommandResult
  | ConsumeItemCommandResult
  | SetItemOwnershipCommandResult
  | ScheduleTriggerCommandResult
  | MoveActorCommandResult
  | MoveTogetherCommandResult
  | ArriveJourneyCommandResult
  | StartActivityCommandResult
  | CompleteActivityCommandResult
  | CancelActivityCommandResult
  | CreateCommitmentCommandResult
  | RaisePressureCommandResult
  | ResolveCommitmentDeadlineCommandResult
  | OpenEngagementCommandResult
  | EndEngagementCommandResult
  | AttemptEntryCommandResult
  | StorytellerRelocateActorCommandResult
  | ConfirmNarratorResultCommandResult
  | MakeDisclosureCommandResult
  | DemoteSoftCanonCommandResult
  | InitializeActorBodyCommandResult
  | ApplyBodySourceCommandResult
  | ApplyBodyModifierCommandResult
  | ApplyBodyConditionCommandResult
  | EndBodyConditionCommandResult
  | ResolveBodyThresholdCommandResult
  | ResolveBodyCollapseCommandResult
  | ResumeActivityCommandResult
  | ApplyItemConditionSourceCommandResult
  | ResolveItemConditionThresholdCommandResult
  | ApplyGarmentOperationCommandResult
  | CreateHouseholdCommandResult
  | SetHouseholdMembershipCommandResult
  | AdjustMaterialLotCommandResult
  | TransferLotQuantityCommandResult
  | SetMeansBandCommandResult
  | ConfigureRestockRoutineCommandResult
  | PromoteItemFromStockCommandResult
  | RunHouseholdRestockCommandResult
  | RecordRelationshipEntryCommandResult
  | RecordRelationshipChangeCommandResult
  | AttemptConsentEscalationCommandResult
  | AcknowledgePressureCommandResult
  | AssignActorLodCommandResult
  | RunRoutinePolicyCommandResult
  | CreateCohortCommandResult
  | AdjustCohortCommandResult
  | PromoteActorFromCohortCommandResult;

// ---------------------------------------------------------------------------
// Branch fork
// ---------------------------------------------------------------------------

export const forkReasonSchema = z.string().trim().min(1).max(500);

/** Who initiated a fork. Forks act on branches, not actors, so no controlled-actor set. */
export const forkPrincipalSchema = z
  .object({
    kind: principalKindSchema,
    principalId: principalIdSchema,
  })
  .strict();

export const branchForkInputSchema = z
  .object({
    parentBranchId: worldBranchIdSchema,
    childBranchId: worldBranchIdSchema,
    /** The last inherited sequence. Zero forks the world at its creation state. */
    atSequence: branchHeadSequenceSchema,
    principal: forkPrincipalSchema,
    reason: forkReasonSchema,
  })
  .strict()
  .refine((input) => input.childBranchId !== input.parentBranchId, {
    message: "A branch cannot fork onto itself",
    path: ["childBranchId"],
  });

export type BranchForkInput = z.infer<typeof branchForkInputSchema>;

export const simulationChecksumSchema = z.string().regex(/^[0-9a-f]{8}$/u);

export const branchForkResultSchema = z
  .object({
    childBranchId: worldBranchIdSchema,
    parentBranchId: worldBranchIdSchema,
    worldId: worldIdSchema,
    forkSequence: branchHeadSequenceSchema,
    forkStorySecond: storySecondSchema,
    version: branchVersionSchema,
    inheritedEventCount: z.number().int().nonnegative(),
    /** Checksum of the child's materialized projection at the fork point. */
    inheritedSnapshotChecksum: simulationChecksumSchema,
    pendingTriggerIds: z.array(triggerIdSchema),
    completedTriggerIds: z.array(triggerIdSchema),
    snapshotId: snapshotIdSchema,
  })
  .strict();

export type BranchForkResult = z.infer<typeof branchForkResultSchema>;

// ---------------------------------------------------------------------------
// Snapshots
// ---------------------------------------------------------------------------

export const itemTransferSnapshotProjectionKind = "item_transfer" as const;
export const itemTransferSnapshotSchemaVersion = 1 as const;

export const simulationSnapshotPayloadSchema = z
  .object({ projection: materialsProjectionSchema })
  .strict();

export const simulationSnapshotSchema = z
  .object({
    id: snapshotIdSchema,
    worldId: worldIdSchema,
    branchId: worldBranchIdSchema,
    projectionKind: z.literal(itemTransferSnapshotProjectionKind),
    sequence: branchHeadSequenceSchema,
    projectionSchemaVersion: z.literal(itemTransferSnapshotSchemaVersion),
    rulesetVersion: rulesetVersionSchema,
    checksum: simulationChecksumSchema,
    /** Zero means the range starts at the (non-evented) world seed. */
    sourceFirstSequence: branchHeadSequenceSchema,
    sourceLastSequence: branchHeadSequenceSchema,
    payload: simulationSnapshotPayloadSchema,
  })
  .strict()
  .refine((snapshot) => snapshot.sourceLastSequence >= snapshot.sourceFirstSequence, {
    message: "Snapshot source range is reversed",
    path: ["sourceLastSequence"],
  })
  .refine((snapshot) => snapshot.sequence === snapshot.sourceLastSequence, {
    message: "Snapshot boundary must equal the end of its source range",
    path: ["sequence"],
  });

export type SimulationSnapshot = z.infer<typeof simulationSnapshotSchema>;

export function deriveSnapshotId(
  branchId: string,
  projectionKind: string,
  sequence: number,
): string {
  return snapshotIdSchema.parse(
    composeSimulationId("snapshot", [branchId, projectionKind, String(sequence)]),
  );
}

// ---------------------------------------------------------------------------
// Projection rebuild and comparison
// ---------------------------------------------------------------------------

export const projectionRebuildResultSchema = z
  .object({
    branchId: worldBranchIdSchema,
    headSequence: branchHeadSequenceSchema,
    source: z.enum(["zero", "snapshot"]),
    snapshotSequence: branchHeadSequenceSchema.optional(),
    replayedEventCount: z.number().int().nonnegative(),
    liveHash: simulationChecksumSchema,
    rebuiltHash: simulationChecksumSchema,
    matches: z.boolean(),
  })
  .strict();

export type ProjectionRebuildResult = z.infer<typeof projectionRebuildResultSchema>;

// ---------------------------------------------------------------------------
// Causal explanation
// ---------------------------------------------------------------------------

const explainedEventSchema = z
  .object({
    id: eventIdSchema,
    branchId: worldBranchIdSchema,
    sequence: branchSequenceSchema,
    storySecond: storySecondSchema,
    type: z.string().min(1),
  })
  .strict();

const explainedCommandSchema = z
  .object({
    id: commandIdSchema,
    branchId: worldBranchIdSchema,
    type: z.string().min(1),
    principal: commandPrincipalSchema,
  })
  .strict();

/**
 * Why an item is where it is: the event that placed it, the command that
 * produced the event, and — when a scheduler dispatched that command — the
 * trigger, its scheduling event, and the scheduling command. Read-only; every
 * field is quoted from immutable records.
 */
export const itemPlacementExplanationSchema = z
  .object({
    branchId: worldBranchIdSchema,
    itemId: itemIdSchema,
    locus: itemLocusSchema,
    /** "seed" when no recorded event has moved the item on this timeline. */
    origin: z.enum(["seed", "event"]),
    event: explainedEventSchema.optional(),
    command: explainedCommandSchema.optional(),
    trigger: z
      .object({
        id: triggerIdSchema,
        branchId: worldBranchIdSchema,
        uniquenessKey: z.string().min(1),
        dueStorySecond: storySecondSchema,
      })
      .strict()
      .optional(),
    schedulingEvent: explainedEventSchema.optional(),
    schedulingCommand: explainedCommandSchema.optional(),
  })
  .strict();

export type ItemPlacementExplanation = z.infer<typeof itemPlacementExplanationSchema>;
