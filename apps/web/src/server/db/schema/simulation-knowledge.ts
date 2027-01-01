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
  vector,
} from "drizzle-orm/pg-core";
import { simBranches } from "./simulation-branches";
import { createdAt, updatedAt } from "./columns";

/**
 * E4.1 observation log: one row per (event, witness),
 * derived deterministically from the event stream — a rebuilt branch mints
 * identical rows, which is why observation ids are derived, not random.
 * No FK to sim_events: a forked child holds observations for ancestor-branch
 * events it reads by reference (R4), never copies.
 */
export const simObservations = pgTable(
  "sim_observations",
  {
    branchId: text("branch_id")
      .notNull()
      .references(() => simBranches.id, { onDelete: "cascade" }),
    observationId: text("observation_id").notNull(),
    sourceEventId: text("source_event_id").notNull(),
    sourceEventSequence: bigint("source_event_sequence", { mode: "number" }).notNull(),
    witnessActorId: text("witness_actor_id").notNull(),
    storySecond: bigint("story_second", { mode: "number" }).notNull(),
    channel: text("channel", {
      enum: ["embodied", "sight", "sound", "touch", "smell", "device", "social"],
    }).notNull(),
    evidenceClass: text("evidence_class", {
      enum: ["direct", "sensory", "reported", "inferred"],
    }).notNull(),
    confidenceFixedPoint: integer("confidence_fixed_point").notNull(),
    detailTier: integer("detail_tier").notNull(),
    derivationVersion: text("derivation_version").notNull(),
    createdAt: createdAt(),
  },
  (t) => [
    primaryKey({ name: "sim_observations_branch_observation_pk", columns: [t.branchId, t.observationId] }),
    index("sim_observations_branch_witness_sequence_idx").on(
      t.branchId,
      t.witnessActorId,
      t.sourceEventSequence,
    ),
    index("sim_observations_branch_event_idx").on(t.branchId, t.sourceEventId),
    check(
      "sim_observations_sequence_safe",
      sql`${t.sourceEventSequence} > 0 AND ${t.sourceEventSequence} <= 9007199254740991`,
    ),
    check(
      "sim_observations_story_second_safe",
      sql`${t.storySecond} >= 0 AND ${t.storySecond} <= 9007199254740991`,
    ),
    check(
      "sim_observations_confidence_range",
      sql`${t.confidenceFixedPoint} >= 0 AND ${t.confidenceFixedPoint} <= 10000`,
    ),
    check("sim_observations_detail_tier_range", sql`${t.detailTier} >= 1 AND ${t.detailTier} <= 3`),
  ],
);

/**
 * E4.2 assertions: claims made on a branch — possibly
 * false; canon truth stays in sim_events. Rows are derived deterministically
 * from disclosure events (ids embed the originating event), so a rebuilt
 * branch mints identical rows. No FK to sim_events for the same reason as
 * sim_observations: a forked child references ancestor events, never copies.
 */
export const simAssertions = pgTable(
  "sim_assertions",
  {
    branchId: text("branch_id")
      .notNull()
      .references(() => simBranches.id, { onDelete: "cascade" }),
    assertionId: text("assertion_id").notNull(),
    propositionKey: text("proposition_key").notNull(),
    subjectIds: jsonb("subject_ids").$type<string[]>().notNull(),
    claimedValue: jsonb("claimed_value").$type<unknown>().notNull(),
    sourceActorId: text("source_actor_id"),
    sourceEventId: text("source_event_id"),
    sourceEventSequence: bigint("source_event_sequence", { mode: "number" }),
    assertedAt: bigint("asserted_at", { mode: "number" }).notNull(),
    validFrom: bigint("valid_from", { mode: "number" }),
    validUntil: bigint("valid_until", { mode: "number" }),
    status: text("status", {
      enum: ["active", "contradicted", "superseded", "retracted"],
    }).notNull(),
    statusChangedAt: bigint("status_changed_at", { mode: "number" }),
    statusCauseEventId: text("status_cause_event_id"),
    derivationVersion: text("derivation_version").notNull(),
    updatedSequence: bigint("updated_sequence", { mode: "number" }).notNull().default(0),
    updatedAt: updatedAt(),
  },
  (t) => [
    primaryKey({ name: "sim_assertions_branch_assertion_pk", columns: [t.branchId, t.assertionId] }),
    index("sim_assertions_branch_proposition_idx").on(t.branchId, t.propositionKey),
    index("sim_assertions_branch_source_event_idx").on(t.branchId, t.sourceEventId),
    check(
      "sim_assertions_asserted_at_safe",
      sql`${t.assertedAt} >= 0 AND ${t.assertedAt} <= 9007199254740991`,
    ),
    check(
      "sim_assertions_validity_order",
      sql`${t.validFrom} IS NULL OR ${t.validUntil} IS NULL OR ${t.validFrom} <= ${t.validUntil}`,
    ),
  ],
);

/**
 * E4.2 beliefs: one actor's held stance toward an
 * assertion, with provenance — the observations it rests on and the chain of
 * tellers it travelled through. Superseded rows keep their history; the
 * active row is the holder's current stance.
 */
export const simBeliefs = pgTable(
  "sim_beliefs",
  {
    branchId: text("branch_id")
      .notNull()
      .references(() => simBranches.id, { onDelete: "cascade" }),
    beliefId: text("belief_id").notNull(),
    holderActorId: text("holder_actor_id").notNull(),
    assertionId: text("assertion_id").notNull(),
    confidenceFixedPoint: integer("confidence_fixed_point").notNull(),
    basisObservationIds: jsonb("basis_observation_ids").$type<string[]>().notNull(),
    learnedFromActorIds: jsonb("learned_from_actor_ids").$type<string[]>().notNull(),
    believedFrom: bigint("believed_from", { mode: "number" }).notNull(),
    believedUntil: bigint("believed_until", { mode: "number" }),
    status: text("status", {
      enum: ["active", "doubted", "rejected", "superseded"],
    }).notNull(),
    statusCauseEventId: text("status_cause_event_id"),
    sourceEventId: text("source_event_id").notNull(),
    sourceEventSequence: bigint("source_event_sequence", { mode: "number" }).notNull(),
    derivationVersion: text("derivation_version").notNull(),
    updatedSequence: bigint("updated_sequence", { mode: "number" }).notNull().default(0),
    updatedAt: updatedAt(),
  },
  (t) => [
    primaryKey({ name: "sim_beliefs_branch_belief_pk", columns: [t.branchId, t.beliefId] }),
    foreignKey({
      name: "sim_beliefs_branch_assertion_fk",
      columns: [t.branchId, t.assertionId],
      foreignColumns: [simAssertions.branchId, simAssertions.assertionId],
    }).onDelete("cascade"),
    index("sim_beliefs_branch_holder_status_idx").on(t.branchId, t.holderActorId, t.status),
    index("sim_beliefs_branch_assertion_idx").on(t.branchId, t.assertionId),
    check(
      "sim_beliefs_confidence_range",
      sql`${t.confidenceFixedPoint} >= 0 AND ${t.confidenceFixedPoint} <= 10000`,
    ),
    check(
      "sim_beliefs_sequence_safe",
      sql`${t.sourceEventSequence} > 0 AND ${t.sourceEventSequence} <= 9007199254740991`,
    ),
    check(
      "sim_beliefs_interval_order",
      sql`${t.believedUntil} IS NULL OR ${t.believedFrom} <= ${t.believedUntil}`,
    ),
  ],
);

/**
 * E4.3 persisted NarrativeCuts. A cut row is IMMUTABLE and
 * addressable: rerender re-reads it and creates nothing; a failed narrator
 * render retries from the same row (ruling 8); armed speech acts confirm
 * against it by id. There is deliberately no update path and no
 * updated_at — recompiling the same cut id must reproduce semantic_hash or
 * fail with a version diagnostic.
 */
export const simNarrativeCuts = pgTable(
  "sim_narrative_cuts",
  {
    branchId: text("branch_id")
      .notNull()
      .references(() => simBranches.id, { onDelete: "cascade" }),
    cutId: text("cut_id").notNull(),
    engagementId: text("engagement_id").notNull(),
    viewpointActorId: text("viewpoint_actor_id").notNull(),
    compilerVersion: text("compiler_version").notNull(),
    semanticHash: text("semantic_hash").notNull(),
    branchVersion: bigint("branch_version", { mode: "number" }).notNull(),
    fromSequence: bigint("from_sequence", { mode: "number" }).notNull(),
    throughSequence: bigint("through_sequence", { mode: "number" }).notNull(),
    fromStorySecond: bigint("from_story_second", { mode: "number" }).notNull(),
    throughStorySecond: bigint("through_story_second", { mode: "number" }).notNull(),
    /** The full parsed cut — the row IS the render input, bit for bit. */
    content: jsonb("content").$type<unknown>().notNull(),
    createdAt: createdAt(),
  },
  (t) => [
    primaryKey({ name: "sim_narrative_cuts_branch_cut_pk", columns: [t.branchId, t.cutId] }),
    index("sim_narrative_cuts_branch_engagement_idx").on(t.branchId, t.engagementId, t.throughSequence),
    check(
      "sim_narrative_cuts_sequence_order",
      sql`${t.fromSequence} >= 0 AND ${t.throughSequence} >= ${t.fromSequence}`,
    ),
    check(
      "sim_narrative_cuts_story_second_order",
      sql`${t.fromStorySecond} >= 0 AND ${t.throughStorySecond} >= ${t.fromStorySecond}`,
    ),
  ],
);

/**
 * E4.3 soft canon (ruling 14): the bounded expiring store
 * of narrator-established details. Rows are derived — every soft_canon_*
 * event carries its full post-fold snapshot, so live upsert and fork replay
 * mint identical rows. Expiry is read-time (valid_until), never a status
 * write; promotion and demotion are audited status moves.
 */
export const simSoftCanon = pgTable(
  "sim_soft_canon",
  {
    branchId: text("branch_id")
      .notNull()
      .references(() => simBranches.id, { onDelete: "cascade" }),
    entryId: text("entry_id").notNull(),
    key: text("key").notNull(),
    scope: text("scope", {
      enum: ["scene", "relationship", "character", "location", "world"],
    }).notNull(),
    subjectIds: jsonb("subject_ids").$type<string[]>().notNull(),
    value: jsonb("value").$type<unknown>().notNull(),
    confidenceFixedPoint: integer("confidence_fixed_point").notNull(),
    firstRecordedAt: bigint("first_recorded_at", { mode: "number" }).notNull(),
    lastRecordedAt: bigint("last_recorded_at", { mode: "number" }).notNull(),
    validUntil: bigint("valid_until", { mode: "number" }),
    sourceCutIds: jsonb("source_cut_ids").$type<string[]>().notNull(),
    status: text("status", { enum: ["active", "promoted", "demoted"] }).notNull(),
    statusChangedAt: bigint("status_changed_at", { mode: "number" }),
    statusCauseEventId: text("status_cause_event_id"),
    rulesVersion: text("rules_version").notNull(),
    derivationVersion: text("derivation_version").notNull(),
    updatedSequence: bigint("updated_sequence", { mode: "number" }).notNull().default(0),
    updatedAt: updatedAt(),
  },
  (t) => [
    primaryKey({ name: "sim_soft_canon_branch_entry_pk", columns: [t.branchId, t.entryId] }),
    index("sim_soft_canon_branch_scope_status_idx").on(t.branchId, t.scope, t.status),
    check(
      "sim_soft_canon_confidence_range",
      sql`${t.confidenceFixedPoint} >= 0 AND ${t.confidenceFixedPoint} <= 10000`,
    ),
    check(
      "sim_soft_canon_recorded_order",
      sql`${t.firstRecordedAt} >= 0 AND ${t.lastRecordedAt} >= ${t.firstRecordedAt}`,
    ),
  ],
);

/**
 * E4.4 memory documents: redacted, indexable recall
 * representations derived from persisted source rows by the memory-index
 * outbox consumer. Eligibility, validity, and privacy are resolved
 * relationally at query time — this table never widens what any
 * viewpoint may see; a missing or stale row only narrows recall.
 */
export const simMemoryDocuments = pgTable(
  "sim_memory_documents",
  {
    branchId: text("branch_id")
      .notNull()
      .references(() => simBranches.id, { onDelete: "cascade" }),
    docId: text("doc_id").notNull(),
    sourceKind: text("source_kind", {
      enum: ["observation", "assertion", "belief", "speech_act", "soft_canon", "authored_lore"],
    }).notNull(),
    sourceId: text("source_id").notNull(),
    sourceEventId: text("source_event_id"),
    firstSequence: bigint("first_sequence", { mode: "number" }).notNull(),
    lastSequence: bigint("last_sequence", { mode: "number" }).notNull(),
    storySecond: bigint("story_second", { mode: "number" }).notNull(),
    visibility: text("visibility", { enum: ["public", "actors", "belief_holders"] }).notNull(),
    eligibleActorIds: jsonb("eligible_actor_ids").$type<string[]>().notNull(),
    aboutEntityIds: jsonb("about_entity_ids").$type<string[]>().notNull(),
    validFromSecond: bigint("valid_from_second", { mode: "number" }).notNull(),
    validUntilSecond: bigint("valid_until_second", { mode: "number" }),
    supersededAtSecond: bigint("superseded_at_second", { mode: "number" }),
    epistemicLabel: text("epistemic_label").notNull(),
    confidenceFixedPoint: integer("confidence_fixed_point"),
    text: text("text").notNull(),
    embedding: vector("embedding", { dimensions: 1536 }),
    embeddingModel: text("embedding_model"),
    docSchemaVersion: integer("doc_schema_version").notNull(),
    updatedSequence: bigint("updated_sequence", { mode: "number" }).notNull().default(0),
    updatedAt: updatedAt(),
  },
  (t) => [
    primaryKey({ name: "sim_memory_documents_branch_doc_pk", columns: [t.branchId, t.docId] }),
    index("sim_memory_documents_branch_kind_idx").on(t.branchId, t.sourceKind),
    index("sim_memory_documents_branch_sequence_idx").on(t.branchId, t.firstSequence),
    check(
      "sim_memory_documents_sequence_order",
      sql`${t.firstSequence} >= 0 AND ${t.lastSequence} >= ${t.firstSequence}`,
    ),
    check(
      "sim_memory_documents_embedding_named",
      sql`(${t.embedding} IS NULL) = (${t.embeddingModel} IS NULL)`,
    ),
  ],
);
