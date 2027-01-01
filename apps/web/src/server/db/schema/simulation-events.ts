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
  timestamp,
  unique,
  uniqueIndex,
} from "drizzle-orm/pg-core";
import type {
  SimulationCommandEnvelope,
  SimulationCommandResultRecord,
  SimulationSnapshot,
} from "@vesper/simulation-core/contracts/branching";
import type { ItemLocus } from "@vesper/simulation-core/contracts/materials";
import { itemMaterialFeedEventKinds } from "@vesper/simulation-core/contracts/outbox";
import { simBranches } from "./simulation-branches";
import { createdAt, updatedAt } from "./columns";

/**
 * Every parsed command outcome, including deterministic rejection and
 * optimistic conflict. The branch/idempotency primary key makes a lost response
 * retry return one durable result; command IDs remain auditable even when a
 * duplicate submission is rejected under the branch lock.
 */
export const simCommands = pgTable(
  "sim_commands",
  {
    branchId: text("branch_id")
      .notNull()
      .references(() => simBranches.id, { onDelete: "cascade" }),
    idempotencyKey: text("idempotency_key").notNull(),
    commandId: text("command_id").notNull(),
    type: text("type").notNull(),
    schemaVersion: integer("schema_version").notNull(),
    expectedVersion: bigint("expected_version", { mode: "number" }).notNull(),
    principalKind: text("principal_kind", {
      enum: ["player", "npc_policy", "npc_deliberator", "system", "director", "storyteller", "migration"],
    }).notNull(),
    envelope: jsonb("envelope").$type<SimulationCommandEnvelope>().notNull(),
    status: text("status", { enum: ["accepted", "rejected", "conflict"] }).notNull(),
    result: jsonb("result").$type<SimulationCommandResultRecord>().notNull(),
    submittedAt: timestamp("submitted_at", { withTimezone: true }).notNull(),
    completedAt: createdAt(),
  },
  (t) => [
    primaryKey({ name: "sim_commands_branch_idempotency_pk", columns: [t.branchId, t.idempotencyKey] }),
    index("sim_commands_branch_command_idx").on(t.branchId, t.commandId),
    index("sim_commands_status_idx").on(t.status, t.completedAt),
    check(
      "sim_commands_expected_version_safe",
      sql`${t.expectedVersion} >= 0 AND ${t.expectedVersion} <= 9007199254740991`,
    ),
    check("sim_commands_schema_version_positive", sql`${t.schemaVersion} > 0`),
  ],
);

/** Immutable, schema-versioned successor-engine domain history. */
export const simEvents = pgTable(
  "sim_events",
  {
    id: text("id").primaryKey(),
    worldId: text("world_id").notNull(),
    branchId: text("branch_id").notNull(),
    sequence: bigint("sequence", { mode: "number" }).notNull(),
    storySecond: bigint("story_second", { mode: "number" }).notNull(),
    type: text("type").notNull(),
    schemaVersion: integer("schema_version").notNull(),
    rulesetVersion: text("ruleset_version").notNull(),
    derivationVersion: text("derivation_version"),
    commandId: text("command_id"),
    causationId: text("causation_id"),
    correlationId: text("correlation_id").notNull(),
    actorIds: jsonb("actor_ids").$type<string[]>().notNull().default([]),
    entityIds: jsonb("entity_ids").$type<string[]>().notNull().default([]),
    locationId: text("location_id"),
    recordedAt: timestamp("recorded_at", { withTimezone: true }).notNull(),
    payload: jsonb("payload").notNull(),
    createdAt: createdAt(),
  },
  (t) => [
    foreignKey({
      name: "sim_events_branch_world_fk",
      columns: [t.branchId, t.worldId],
      foreignColumns: [simBranches.id, simBranches.worldId],
    }).onDelete("cascade"),
    uniqueIndex("sim_events_branch_sequence_unique").on(t.branchId, t.sequence),
    unique("sim_events_branch_id_unique").on(t.branchId, t.id),
    index("sim_events_branch_command_idx").on(t.branchId, t.commandId),
    index("sim_events_type_idx").on(t.type),
    check(
      "sim_events_sequence_safe",
      sql`${t.sequence} > 0 AND ${t.sequence} <= 9007199254740991`,
    ),
    check(
      "sim_events_story_second_safe",
      sql`${t.storySecond} >= 0 AND ${t.storySecond} <= 9007199254740991`,
    ),
    check("sim_events_schema_version_positive", sql`${t.schemaVersion} > 0`),
  ],
);

/**
 * Delivery obligations created atomically with authoritative simulation events.
 * Consumers may lag or fail; this table and every downstream projection remain
 * disposable coordination state rather than world truth.
 */
export const simOutbox = pgTable(
  "sim_outbox",
  {
    id: text("id").primaryKey(),
    worldId: text("world_id").notNull(),
    branchId: text("branch_id").notNull(),
    sourceEventId: text("source_event_id").notNull(),
    firstSequence: bigint("first_sequence", { mode: "number" }).notNull(),
    lastSequence: bigint("last_sequence", { mode: "number" }).notNull(),
    consumerKind: text("consumer_kind").notNull(),
    schemaVersion: integer("schema_version").notNull(),
    payload: jsonb("payload").$type<{ sourceEventId: string }>().notNull(),
    state: text("state", { enum: ["pending", "processing", "completed", "failed"] })
      .notNull()
      .default("pending"),
    attempts: integer("attempts").notNull().default(0),
    availableAt: timestamp("available_at", { withTimezone: true }).notNull().defaultNow(),
    leaseOwner: text("lease_owner"),
    leaseExpiresAt: timestamp("lease_expires_at", { withTimezone: true }),
    lastError: text("last_error"),
    completedAt: timestamp("completed_at", { withTimezone: true }),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    foreignKey({
      name: "sim_outbox_branch_world_fk",
      columns: [t.branchId, t.worldId],
      foreignColumns: [simBranches.id, simBranches.worldId],
    }).onDelete("cascade"),
    foreignKey({
      name: "sim_outbox_branch_event_fk",
      columns: [t.branchId, t.sourceEventId],
      foreignColumns: [simEvents.branchId, simEvents.id],
    }).onDelete("cascade"),
    unique("sim_outbox_consumer_event_unique").on(t.consumerKind, t.branchId, t.sourceEventId),
    index("sim_outbox_claim_idx").on(t.consumerKind, t.state, t.availableAt, t.firstSequence),
    index("sim_outbox_branch_sequence_idx").on(t.consumerKind, t.branchId, t.firstSequence),
    check(
      "sim_outbox_sequence_range_safe",
      sql`${t.firstSequence} > 0 AND ${t.firstSequence} <= ${t.lastSequence} AND ${t.lastSequence} <= 9007199254740991`,
    ),
    check("sim_outbox_schema_version_positive", sql`${t.schemaVersion} > 0`),
    check("sim_outbox_attempts_nonnegative", sql`${t.attempts} >= 0`),
    check(
      "sim_outbox_processing_has_lease",
      sql`${t.state} <> 'processing' OR (${t.leaseOwner} IS NOT NULL AND ${t.leaseExpiresAt} IS NOT NULL)`,
    ),
  ],
);

/** Greatest contiguous source sequence committed by one consumer on one branch. */
export const simConsumerCheckpoints = pgTable(
  "sim_consumer_checkpoints",
  {
    consumerKind: text("consumer_kind").notNull(),
    branchId: text("branch_id")
      .notNull()
      .references(() => simBranches.id, { onDelete: "cascade" }),
    throughSequence: bigint("through_sequence", { mode: "number" }).notNull().default(0),
    projectionSchemaVersion: integer("projection_schema_version").notNull(),
    updatedAt: updatedAt(),
  },
  (t) => [
    primaryKey({
      name: "sim_consumer_checkpoints_consumer_branch_pk",
      columns: [t.consumerKind, t.branchId],
    }),
    check(
      "sim_consumer_checkpoints_sequence_safe",
      sql`${t.throughSequence} >= 0 AND ${t.throughSequence} <= 9007199254740991`,
    ),
    check(
      "sim_consumer_checkpoints_schema_version_positive",
      sql`${t.projectionSchemaVersion} > 0`,
    ),
  ],
);

/**
 * First disposable async projection: one stable row per material movement
 * event. E5.3 bumps this to schema version 2 — `eventKind` distinguishes a
 * transfer from a destruction, and `fromLocus`/`toLocus` carry the locus-model
 * placement (a destruction's `toLocus` is its terminal `gone` locus).
 */
export const simItemTransferFeed = pgTable(
  "sim_item_transfer_feed",
  {
    consumerKind: text("consumer_kind").notNull(),
    branchId: text("branch_id").notNull(),
    sourceEventId: text("source_event_id").notNull(),
    sourceSequence: bigint("source_sequence", { mode: "number" }).notNull(),
    storySecond: bigint("story_second", { mode: "number" }).notNull(),
    actorId: text("actor_id").notNull(),
    itemId: text("item_id").notNull(),
    eventKind: text("event_kind", { enum: itemMaterialFeedEventKinds }).notNull(),
    fromLocus: jsonb("from_locus").$type<ItemLocus>().notNull(),
    toLocus: jsonb("to_locus").$type<ItemLocus>().notNull(),
    projectionSchemaVersion: integer("projection_schema_version").notNull(),
    createdAt: createdAt(),
  },
  (t) => [
    primaryKey({
      name: "sim_item_transfer_feed_consumer_branch_event_pk",
      columns: [t.consumerKind, t.branchId, t.sourceEventId],
    }),
    foreignKey({
      name: "sim_item_transfer_feed_branch_event_fk",
      columns: [t.branchId, t.sourceEventId],
      foreignColumns: [simEvents.branchId, simEvents.id],
    }).onDelete("cascade"),
    unique("sim_item_transfer_feed_branch_sequence_unique").on(
      t.consumerKind,
      t.branchId,
      t.sourceSequence,
    ),
    index("sim_item_transfer_feed_branch_story_idx").on(t.branchId, t.storySecond),
    check(
      "sim_item_transfer_feed_sequence_safe",
      sql`${t.sourceSequence} > 0 AND ${t.sourceSequence} <= 9007199254740991`,
    ),
    check(
      "sim_item_transfer_feed_story_second_safe",
      sql`${t.storySecond} >= 0 AND ${t.storySecond} <= 9007199254740991`,
    ),
    check(
      "sim_item_transfer_feed_schema_version_positive",
      sql`${t.projectionSchemaVersion} > 0`,
    ),
  ],
);

/**
 * Replay checkpoints. A snapshot carries the full projection
 * payload at its sequence so replay can resume there instead of walking to the
 * root; it may be discarded at any time without changing truth, and tests must
 * periodically rebuild from zero so a wrong snapshot cannot hide a replay
 * defect.
 */
export const simSnapshots = pgTable(
  "sim_snapshots",
  {
    id: text("id").primaryKey(),
    worldId: text("world_id").notNull(),
    branchId: text("branch_id").notNull(),
    projectionKind: text("projection_kind").notNull(),
    sequence: bigint("sequence", { mode: "number" }).notNull(),
    projectionSchemaVersion: integer("projection_schema_version").notNull(),
    rulesetVersion: text("ruleset_version").notNull(),
    checksum: text("checksum").notNull(),
    /** Zero marks a range that starts at the non-evented world seed. */
    sourceFirstSequence: bigint("source_first_sequence", { mode: "number" }).notNull(),
    sourceLastSequence: bigint("source_last_sequence", { mode: "number" }).notNull(),
    payload: jsonb("payload").$type<SimulationSnapshot["payload"]>().notNull(),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    foreignKey({
      name: "sim_snapshots_branch_world_fk",
      columns: [t.branchId, t.worldId],
      foreignColumns: [simBranches.id, simBranches.worldId],
    }).onDelete("cascade"),
    unique("sim_snapshots_branch_kind_sequence_unique").on(t.branchId, t.projectionKind, t.sequence),
    index("sim_snapshots_branch_idx").on(t.branchId, t.projectionKind, t.sequence),
    check(
      "sim_snapshots_sequence_safe",
      sql`${t.sequence} >= 0 AND ${t.sequence} <= 9007199254740991`,
    ),
    check("sim_snapshots_schema_version_positive", sql`${t.projectionSchemaVersion} > 0`),
    check(
      "sim_snapshots_source_range_safe",
      sql`${t.sourceFirstSequence} >= 0 AND ${t.sourceFirstSequence} <= ${t.sourceLastSequence} AND ${t.sourceLastSequence} <= 9007199254740991`,
    ),
  ],
);
