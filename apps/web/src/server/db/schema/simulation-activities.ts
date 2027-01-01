import { sql } from "drizzle-orm";
import {
  bigint,
  check,
  foreignKey,
  index,
  integer,
  jsonb,
  pgTable,
  primaryKey,
  text,
} from "drizzle-orm/pg-core";
import type {
  ActivityClaim,
  SimulationActionDefinition,
} from "@vesper/simulation-core/contracts/activities";
import type { CommitmentKnowledgeSource } from "@vesper/simulation-core/contracts/commitments";
import { simBranches } from "./simulation-branches";
import { simZones } from "./simulation-space";
import { updatedAt } from "./columns";

/**
 * E3.2 authored action catalog: branch-scoped seeded statics (like topology).
 * The typed payload is parsed through actionDefinitionSchema at every read —
 * a definition edit is data, never a migration.
 */
export const simActionDefinitions = pgTable(
  "sim_action_definitions",
  {
    branchId: text("branch_id")
      .notNull()
      .references(() => simBranches.id, { onDelete: "cascade" }),
    actionDefinitionId: text("action_definition_id").notNull(),
    version: integer("version").notNull(),
    payload: jsonb("payload").$type<SimulationActionDefinition>().notNull(),
    updatedAt: updatedAt(),
  },
  (t) => [
    primaryKey({
      name: "sim_action_definitions_branch_action_pk",
      columns: [t.branchId, t.actionDefinitionId],
    }),
    check("sim_action_definitions_version_positive", sql`${t.version} > 0`),
  ],
);

/**
 * E3.2 activity instances. Claims are projected from
 * these rows — an actor's held claims are the claims of their non-terminal
 * activities — so a crashed worker can never orphan a claim.
 */
export const simActivities = pgTable(
  "sim_activities",
  {
    branchId: text("branch_id")
      .notNull()
      .references(() => simBranches.id, { onDelete: "cascade" }),
    activityInstanceId: text("activity_instance_id").notNull(),
    actionDefinitionId: text("action_definition_id").notNull(),
    actionVersion: integer("action_version").notNull(),
    actorIds: jsonb("actor_ids").$type<string[]>().notNull(),
    zoneId: text("zone_id").notNull(),
    phase: text("phase", {
      enum: ["queued", "preparing", "active", "paused", "interrupted", "completed", "failed", "cancelled"],
    }).notNull(),
    startedAt: bigint("started_at", { mode: "number" }),
    expectedCompleteAt: bigint("expected_complete_at", { mode: "number" }),
    progressFixedPoint: integer("progress_fixed_point").notNull().default(0),
    claims: jsonb("claims").$type<ActivityClaim[]>().notNull(),
    /** Items reserved at start, held across every claim-holding phase. */
    reservedItemIds: jsonb("reserved_item_ids").$type<string[]>().notNull().default([]),
    sourceCommandId: text("source_command_id").notNull(),
    updatedSequence: bigint("updated_sequence", { mode: "number" }).notNull().default(0),
    updatedAt: updatedAt(),
  },
  (t) => [
    primaryKey({
      name: "sim_activities_branch_activity_pk",
      columns: [t.branchId, t.activityInstanceId],
    }),
    foreignKey({
      name: "sim_activities_branch_zone_fk",
      columns: [t.branchId, t.zoneId],
      foreignColumns: [simZones.branchId, simZones.zoneId],
    }).onDelete("cascade"),
    index("sim_activities_branch_phase_idx").on(t.branchId, t.phase),
    check("sim_activities_action_version_positive", sql`${t.actionVersion} > 0`),
    check(
      "sim_activities_progress_range",
      sql`${t.progressFixedPoint} >= 0 AND ${t.progressFixedPoint} <= 1000000`,
    ),
  ],
);

/**
 * E3.3 commitments. The window and derivation columns are
 * captured at creation (the creating event records them too); status is the
 * state machine driven by the notice and deadline triggers.
 */
export const simCommitments = pgTable(
  "sim_commitments",
  {
    branchId: text("branch_id")
      .notNull()
      .references(() => simBranches.id, { onDelete: "cascade" }),
    commitmentId: text("commitment_id").notNull(),
    actorId: text("actor_id").notNull(),
    kind: text("kind", { enum: ["shift", "appointment", "promise", "reservation", "routine"] }).notNull(),
    /** Nullable (E5.5 slice 2): a destinationless commitment carries no spatial obligation. */
    destinationZoneId: text("destination_zone_id"),
    /** E5.5 slice 2: the counterpart a promise runs toward. */
    promisedToActorId: text("promised_to_actor_id"),
    /** E5.5 slice 2: the `missed` commitment this one repairs (self-referential). */
    repairsCommitmentId: text("repairs_commitment_id"),
    earliestArrival: bigint("earliest_arrival", { mode: "number" }),
    targetArrival: bigint("target_arrival", { mode: "number" }),
    latestArrival: bigint("latest_arrival", { mode: "number" }).notNull(),
    expectedDurationSeconds: bigint("expected_duration_seconds", { mode: "number" }),
    priority: integer("priority").notNull().default(0),
    flexibility: text("flexibility", { enum: ["soft", "negotiable", "firm", "hard"] }).notNull(),
    preparationSeconds: bigint("preparation_seconds", { mode: "number" }).notNull().default(0),
    reliabilityBufferSeconds: bigint("reliability_buffer_seconds", { mode: "number" }).notNull().default(0),
    noticeLeadSeconds: bigint("notice_lead_seconds", { mode: "number" }).notNull().default(0),
    status: text("status", {
      enum: [
        "planned",
        "noticed",
        "accepted",
        "declined",
        "in_progress",
        "kept",
        "late",
        "missed",
        "cancelled",
      ],
    }).notNull(),
    knowledgeSource: jsonb("knowledge_source").$type<CommitmentKnowledgeSource>().notNull(),
    sourceCommandId: text("source_command_id").notNull(),
    updatedSequence: bigint("updated_sequence", { mode: "number" }).notNull().default(0),
    updatedAt: updatedAt(),
  },
  (t) => [
    primaryKey({ name: "sim_commitments_branch_commitment_pk", columns: [t.branchId, t.commitmentId] }),
    foreignKey({
      name: "sim_commitments_branch_zone_fk",
      columns: [t.branchId, t.destinationZoneId],
      foreignColumns: [simZones.branchId, simZones.zoneId],
    }).onDelete("cascade"),
    foreignKey({
      name: "sim_commitments_repairs_commitment_fk",
      columns: [t.branchId, t.repairsCommitmentId],
      foreignColumns: [t.branchId, t.commitmentId],
      // Self-referential — DEFERRABLE INITIALLY DEFERRED hand-edit, 0069/0076 precedent.
    }).onDelete("no action"),
    index("sim_commitments_branch_status_idx").on(t.branchId, t.status),
    check(
      "sim_commitments_latest_arrival_safe",
      sql`${t.latestArrival} >= 0 AND ${t.latestArrival} <= 9007199254740991`,
    ),
  ],
);

/** E3.3 temporal pressures, one per commitment notice. */
export const simTemporalPressures = pgTable(
  "sim_temporal_pressures",
  {
    branchId: text("branch_id")
      .notNull()
      .references(() => simBranches.id, { onDelete: "cascade" }),
    pressureId: text("pressure_id").notNull(),
    actorId: text("actor_id").notNull(),
    sourceCommitmentId: text("source_commitment_id").notNull(),
    noticeAt: bigint("notice_at", { mode: "number" }).notNull(),
    decideBy: bigint("decide_by", { mode: "number" }).notNull(),
    actBy: bigint("act_by", { mode: "number" }).notNull(),
    severity: text("severity", { enum: ["background", "salient", "urgent", "hard"] }).notNull(),
    acknowledgedAt: bigint("acknowledged_at", { mode: "number" }),
    /** E5.5 slice 3: severity captured at acknowledgment time. */
    acknowledgedSeverity: text("acknowledged_severity", {
      enum: ["background", "salient", "urgent", "hard"],
    }),
    resolvedAt: bigint("resolved_at", { mode: "number" }),
    updatedSequence: bigint("updated_sequence", { mode: "number" }).notNull().default(0),
    updatedAt: updatedAt(),
  },
  (t) => [
    primaryKey({ name: "sim_temporal_pressures_branch_pressure_pk", columns: [t.branchId, t.pressureId] }),
    foreignKey({
      name: "sim_temporal_pressures_branch_commitment_fk",
      columns: [t.branchId, t.sourceCommitmentId],
      foreignColumns: [simCommitments.branchId, simCommitments.commitmentId],
    }).onDelete("cascade"),
    index("sim_temporal_pressures_branch_actor_idx").on(t.branchId, t.actorId),
    check("sim_temporal_pressures_ordering", sql`${t.noticeAt} <= ${t.decideBy} AND ${t.decideBy} <= ${t.actBy}`),
  ],
);

/**
 * E3.4 engagements. Attention claims are projected from
 * these rows exactly as activity claims are — a crashed worker cannot orphan
 * a conversation's hold on its participants.
 */
export const simEngagements = pgTable(
  "sim_engagements",
  {
    branchId: text("branch_id")
      .notNull()
      .references(() => simBranches.id, { onDelete: "cascade" }),
    engagementId: text("engagement_id").notNull(),
    participantIds: jsonb("participant_ids").$type<string[]>().notNull(),
    channel: text("channel", { enum: ["co_present", "text", "voice", "video", "mixed"] }).notNull(),
    locationId: text("location_id"),
    zoneId: text("zone_id"),
    state: text("state", {
      enum: ["opening", "active", "winding_down", "ended", "interrupted"],
    }).notNull(),
    openedAt: bigint("opened_at", { mode: "number" }).notNull(),
    attentionClaim: jsonb("attention_claim").$type<ActivityClaim>().notNull(),
    /** E5.5 slice 3: temporal-pressure ids acknowledged within this engagement. */
    acknowledgedPressureIds: jsonb("acknowledged_pressure_ids").$type<string[]>().notNull().default([]),
    sourceCommandId: text("source_command_id").notNull(),
    updatedSequence: bigint("updated_sequence", { mode: "number" }).notNull().default(0),
    updatedAt: updatedAt(),
  },
  (t) => [
    primaryKey({ name: "sim_engagements_branch_engagement_pk", columns: [t.branchId, t.engagementId] }),
    index("sim_engagements_branch_state_idx").on(t.branchId, t.state),
    check(
      "sim_engagements_co_present_has_zone",
      sql`${t.channel} <> 'co_present' OR ${t.zoneId} IS NOT NULL`,
    ),
  ],
);
