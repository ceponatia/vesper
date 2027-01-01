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
import type { CohortPresenceWindow } from "@vesper/simulation-core/contracts/cohorts";
import type { RelationshipLedgerPayload } from "@vesper/simulation-core/contracts/social";
import {
  relationshipLedgerKinds,
  relationshipLedgerProvenances,
} from "@vesper/simulation-core/contracts/social";
import { inferenceLods } from "@vesper/simulation-core/contracts/deliberation";
import { simulationLods } from "@vesper/simulation-core/contracts/lod";
import { simBranches } from "./simulation-branches";
import { createdAt, updatedAt } from "./columns";

/** Minimum character facts needed by the simulation's actor-registry stores. */
export const simCharacters = pgTable(
  "sim_characters",
  {
    branchId: text("branch_id")
      .notNull()
      .references(() => simBranches.id, { onDelete: "cascade" }),
    characterId: text("character_id").notNull(),
    name: text("name").notNull(),
    updatedAt: updatedAt(),
  },
  (t) => [
    primaryKey({ name: "sim_characters_branch_character_pk", columns: [t.branchId, t.characterId] }),
  ],
);

/**
 * Exactly one physical locus per actor per branch — the primary key IS that
 * invariant. Shape checks keep an `at` row from carrying journey fields
 * and an `in_transit` row from carrying place fields.
 */
export const simPhysicalLoci = pgTable(
  "sim_physical_loci",
  {
    branchId: text("branch_id")
      .notNull()
      .references(() => simBranches.id, { onDelete: "cascade" }),
    actorId: text("actor_id").notNull(),
    kind: text("kind", { enum: ["at", "in_transit"] }).notNull(),
    locationId: text("location_id"),
    zoneId: text("zone_id"),
    since: bigint("since", { mode: "number" }),
    journeyId: text("journey_id"),
    linkId: text("link_id"),
    enteredAt: bigint("entered_at", { mode: "number" }),
    earliestExitAt: bigint("earliest_exit_at", { mode: "number" }),
    updatedSequence: bigint("updated_sequence", { mode: "number" }).notNull().default(0),
    updatedAt: updatedAt(),
  },
  (t) => [
    primaryKey({ name: "sim_physical_loci_branch_actor_pk", columns: [t.branchId, t.actorId] }),
    foreignKey({
      name: "sim_physical_loci_branch_actor_fk",
      columns: [t.branchId, t.actorId],
      foreignColumns: [simCharacters.branchId, simCharacters.characterId],
    }).onDelete("cascade"),
    check(
      "sim_physical_loci_at_shape",
      sql`${t.kind} <> 'at' OR (${t.locationId} IS NOT NULL AND ${t.zoneId} IS NOT NULL AND ${t.since} IS NOT NULL AND ${t.journeyId} IS NULL AND ${t.linkId} IS NULL AND ${t.enteredAt} IS NULL AND ${t.earliestExitAt} IS NULL)`,
    ),
    check(
      "sim_physical_loci_transit_shape",
      sql`${t.kind} <> 'in_transit' OR (${t.journeyId} IS NOT NULL AND ${t.linkId} IS NOT NULL AND ${t.enteredAt} IS NOT NULL AND ${t.earliestExitAt} IS NOT NULL AND ${t.locationId} IS NULL AND ${t.zoneId} IS NULL AND ${t.since} IS NULL)`,
    ),
  ],
);

/**
 * E5.5 relationship ledger. Append-only — no update path
 * except the derived-vs-authored distinction and payload are fixed at insert.
 * `entry_id` is derived (never caller identity) but IS the natural PK
 * (unlike E5.4's lots/means-bands, an entry has no discriminated-nullable-
 * column locus problem — `from_actor_id`/`to_actor_id` are always populated).
 */
export const simRelationshipLedger = pgTable(
  "sim_relationship_ledger",
  {
    branchId: text("branch_id")
      .notNull()
      .references(() => simBranches.id, { onDelete: "cascade" }),
    entryId: text("entry_id").notNull(),
    kind: text("kind", { enum: relationshipLedgerKinds }).notNull(),
    fromActorId: text("from_actor_id").notNull(),
    toActorId: text("to_actor_id").notNull(),
    provenance: text("provenance", { enum: relationshipLedgerProvenances }).notNull(),
    payload: jsonb("payload").$type<RelationshipLedgerPayload>().notNull(),
    detail: text("detail"),
    sourceEventId: text("source_event_id").notNull(),
    sequence: bigint("sequence", { mode: "number" }).notNull(),
    storySecond: bigint("story_second", { mode: "number" }).notNull(),
    derivationVersion: text("derivation_version").notNull(),
    createdAt: createdAt(),
  },
  (t) => [
    primaryKey({ name: "sim_relationship_ledger_branch_entry_pk", columns: [t.branchId, t.entryId] }),
    foreignKey({
      name: "sim_relationship_ledger_from_actor_fk",
      columns: [t.branchId, t.fromActorId],
      foreignColumns: [simCharacters.branchId, simCharacters.characterId],
    }).onDelete("no action"),
    foreignKey({
      name: "sim_relationship_ledger_to_actor_fk",
      columns: [t.branchId, t.toActorId],
      foreignColumns: [simCharacters.branchId, simCharacters.characterId],
    }).onDelete("no action"),
    index("sim_relationship_ledger_branch_dyad_idx").on(t.branchId, t.fromActorId, t.toActorId),
    index("sim_relationship_ledger_branch_kind_idx").on(t.branchId, t.kind),
    check("sim_relationship_ledger_distinct_actors", sql`${t.fromActorId} <> ${t.toActorId}`),
  ],
);

/**
 * E6.1 actor LOD ledger. One row per assigned actor —
 * an actor with no row reads the versioned registry defaults, so the table
 * stays sparse (background casts arm nothing, mirrors `sim_body_rhythms`'
 * assumed-rhythm rule). Live/evented: `assign_actor_lod` upserts this row and
 * appends `actor_lod_assigned`; fork children rebuild it from inherited events.
 */
export const simActorLods = pgTable(
  "sim_actor_lods",
  {
    branchId: text("branch_id")
      .notNull()
      .references(() => simBranches.id, { onDelete: "cascade" }),
    actorId: text("actor_id").notNull(),
    simulationLod: text("simulation_lod", { enum: simulationLods }).notNull(),
    inferenceLod: text("inference_lod", { enum: inferenceLods }).notNull(),
    registryVersion: text("registry_version").notNull(),
    assignedAtStorySecond: bigint("assigned_at_story_second", { mode: "number" }).notNull(),
    updatedSequence: bigint("updated_sequence", { mode: "number" }).notNull().default(0),
    updatedAt: updatedAt(),
  },
  (t) => [
    primaryKey({ name: "sim_actor_lods_branch_actor_pk", columns: [t.branchId, t.actorId] }),
    foreignKey({
      name: "sim_actor_lods_actor_fk",
      columns: [t.branchId, t.actorId],
      foreignColumns: [simCharacters.branchId, simCharacters.characterId],
    }).onDelete("no action"),
  ],
);

/**
 * E6.3 population cohorts: one branch-scoped row per
 * conserved background count. State is fully evented (`cohort_created` /
 * `cohort_adjusted`); fork children rebuild rows from inherited events, and
 * presence at a zone is an analytic read over `presence_windows` — never a
 * row write. Presence-window zones are validated at command time against
 * live zones, not FK-enforced: zone rows are branch-seeded topology while
 * cohorts arrive later by command, and a fail-closed resolver check keeps
 * the integrity without coupling the two seeding orders.
 */
export const simCohorts = pgTable(
  "sim_cohorts",
  {
    branchId: text("branch_id")
      .notNull()
      .references(() => simBranches.id, { onDelete: "cascade" }),
    cohortId: text("cohort_id").notNull(),
    name: text("name").notNull(),
    population: integer("population").notNull(),
    presenceWindows: jsonb("presence_windows").$type<CohortPresenceWindow[]>().notNull(),
    registryVersion: text("registry_version").notNull(),
    updatedSequence: bigint("updated_sequence", { mode: "number" }).notNull().default(0),
    updatedAt: updatedAt(),
  },
  (t) => [
    primaryKey({ name: "sim_cohorts_branch_cohort_pk", columns: [t.branchId, t.cohortId] }),
    check("sim_cohorts_population_nonnegative", sql`${t.population} >= 0`),
  ],
);
