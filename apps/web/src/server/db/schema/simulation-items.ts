import { sql } from "drizzle-orm";
import {
  bigint,
  boolean,
  check,
  foreignKey,
  index,
  integer,
  jsonb,
  pgTable,
  primaryKey,
  text,
} from "drizzle-orm/pg-core";
import type { BodyModifierOperation } from "@vesper/simulation-core/contracts/bodies";
import type {
  ContainerAccessPolicy,
  ItemConsumptionEffect,
} from "@vesper/simulation-core/contracts/materials";
import { itemGoneBases } from "@vesper/simulation-core/contracts/materials";
import { simBranches } from "./simulation-branches";
import { simCharacters } from "./simulation-actors";
import { simZones } from "./simulation-space";
import { createdAt, updatedAt } from "./columns";

/**
 * Stable item identity and display facts, separate from mutable placement
 * (`sim_item_holdings`). E5.3 adds the material-classification key resource
 * costs reference, social ownership (distinct from holding), and
 * an optional container declaration — capacity and access are both-null
 * (not a container) or both-set, never one without the other.
 */
export const simItems = pgTable(
  "sim_items",
  {
    branchId: text("branch_id")
      .notNull()
      .references(() => simBranches.id, { onDelete: "cascade" }),
    itemId: text("item_id").notNull(),
    name: text("name").notNull(),
    /** Authored classification key resource costs reference (E5.3). */
    materialKindKey: text("material_kind_key"),
    /** Authored body effects a consumption applies, in authored order. Null = not consumable. */
    consumptionEffects: jsonb("consumption_effects").$type<ItemConsumptionEffect[]>(),
    /** Social ownership — null = unowned. Changed only by item_ownership_set. */
    ownerActorId: text("owner_actor_id"),
    /** Present iff this item is itself a container; paired with containerAccess. */
    containerCapacityCount: bigint("container_capacity_count", { mode: "number" }),
    containerAccess: jsonb("container_access").$type<ContainerAccessPolicy>(),
    /**
     * E5.3 slice 3: whether wear/cleanliness are tracked
     * for this item. Meters/modifiers lazily initialize the first time a
     * condition-touching operation reaches a tracked item — this flag alone
     * gates whether that ever happens.
     */
    conditionTracked: boolean("condition_tracked").notNull().default(false),
    /**
     * The shared garment blueprint (`contracts/items/garment-blueprint.ts`) for
     * a clothing item, minted at world seed from the wardrobe definition by
     * `garmentBlueprintForSeed` and never rewritten: a STATIC, copied to a fork
     * child alongside `name` rather than replayed from events. Null for every
     * item that is not a garment, and for garments seeded before the column
     * existed.
     *
     * Opaque here and in `@vesper/simulation-core` (which only checks that it
     * is a JSON object, so the package never learns the app's wardrobe
     * vocabulary). The application parses it with `garmentBlueprintSchema`
     * through `parseOr` at the read boundary — a missing or unreadable value
     * degrades to `degradedGarmentBlueprint()` with a diagnostic, never a
     * throw and never a bare body (docs/engine/materials.md §Garments).
     */
    garmentBlueprint: jsonb("garment_blueprint").$type<unknown>(),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    primaryKey({ name: "sim_items_branch_item_pk", columns: [t.branchId, t.itemId] }),
    check(
      "sim_items_container_capacity_safe",
      sql`${t.containerCapacityCount} IS NULL OR (${t.containerCapacityCount} >= 0 AND ${t.containerCapacityCount} <= 9007199254740991)`,
    ),
    check(
      "sim_items_container_shape",
      sql`(${t.containerCapacityCount} IS NULL) = (${t.containerAccess} IS NULL)`,
    ),
  ],
);

/**
 * One row per item is the database-enforced exclusive holding invariant:
 * every item has exactly one holding locus. `locusKind` discriminates which of
 * `actorId`/`slotKey`/`containerItemId`/`zoneId`/`goneBasis` is populated — the
 * per-kind CHECK constraints below enforce exactly one reference set per row.
 * `gone` is terminal — no transition leaves it. `updatedSequence`
 * identifies the event boundary that last changed placement.
 */
export const simItemHoldings = pgTable(
  "sim_item_holdings",
  {
    branchId: text("branch_id").notNull(),
    itemId: text("item_id").notNull(),
    locusKind: text("locus_kind", { enum: ["held", "worn", "container", "zone", "gone"] }).notNull(),
    /** held/worn: the carrying/wearing actor. Null for container/zone/gone. */
    actorId: text("actor_id"),
    /** worn only: the free-text slot key (v1). Null otherwise. */
    slotKey: text("slot_key"),
    /** container only: the item this one sits inside. Null otherwise. */
    containerItemId: text("container_item_id"),
    /** zone only: the zone this item rests at. Null otherwise. */
    zoneId: text("zone_id"),
    /** gone only: the terminal disposition. Null otherwise. */
    goneBasis: text("gone_basis", { enum: itemGoneBases }),
    updatedSequence: bigint("updated_sequence", { mode: "number" }).notNull().default(0),
    updatedAt: updatedAt(),
  },
  (t) => [
    primaryKey({ name: "sim_item_holdings_branch_item_pk", columns: [t.branchId, t.itemId] }),
    foreignKey({
      name: "sim_item_holdings_item_fk",
      columns: [t.branchId, t.itemId],
      foreignColumns: [simItems.branchId, simItems.itemId],
    }).onDelete("cascade"),
    foreignKey({
      name: "sim_item_holdings_actor_fk",
      columns: [t.branchId, t.actorId],
      foreignColumns: [simCharacters.branchId, simCharacters.characterId],
      // Nullable composite FK: MATCH SIMPLE means a null actorId (container/
      // zone/gone rows) is never checked against sim_characters. Drizzle
      // cannot express FK deferrability — hand-edited in migration 0069 (the
      // 0054 precedent) to DEFERRABLE INITIALLY DEFERRED, alongside the other
      // two FKs below: a world/branch teardown cascades sim_characters and
      // sim_item_holdings from the SAME sim_branches delete, and Postgres does
      // not order sibling cascades against each other, so a non-deferred FK
      // here can fire before the row it references is (about to be) gone too.
    }).onDelete("no action"),
    foreignKey({
      name: "sim_item_holdings_container_item_fk",
      columns: [t.branchId, t.containerItemId],
      foreignColumns: [simItems.branchId, simItems.itemId],
      // Drizzle cannot express FK deferrability. Hand-edited in migration 0069
      // (the 0054 precedent) to DEFERRABLE INITIALLY DEFERRED — see the actor
      // FK comment above for why a branch-cascade teardown needs this.
    }).onDelete("no action"),
    foreignKey({
      name: "sim_item_holdings_zone_fk",
      columns: [t.branchId, t.zoneId],
      foreignColumns: [simZones.branchId, simZones.zoneId],
      // Drizzle cannot express FK deferrability. Hand-edited in migration 0069
      // (the 0054 precedent) to DEFERRABLE INITIALLY DEFERRED — see the actor
      // FK comment above for why a branch-cascade teardown needs this.
    }).onDelete("no action"),
    index("sim_item_holdings_container_item_idx").on(t.branchId, t.containerItemId),
    index("sim_item_holdings_actor_idx").on(t.branchId, t.actorId),
    index("sim_item_holdings_zone_idx").on(t.branchId, t.zoneId),
    check(
      "sim_item_holdings_updated_sequence_safe",
      sql`${t.updatedSequence} >= 0 AND ${t.updatedSequence} <= 9007199254740991`,
    ),
    check(
      "sim_item_holdings_held_shape",
      sql`${t.locusKind} <> 'held' OR (${t.actorId} IS NOT NULL AND ${t.slotKey} IS NULL AND ${t.containerItemId} IS NULL AND ${t.zoneId} IS NULL AND ${t.goneBasis} IS NULL)`,
    ),
    check(
      "sim_item_holdings_worn_shape",
      sql`${t.locusKind} <> 'worn' OR (${t.actorId} IS NOT NULL AND ${t.slotKey} IS NOT NULL AND ${t.containerItemId} IS NULL AND ${t.zoneId} IS NULL AND ${t.goneBasis} IS NULL)`,
    ),
    check(
      "sim_item_holdings_container_shape",
      sql`${t.locusKind} <> 'container' OR (${t.containerItemId} IS NOT NULL AND ${t.actorId} IS NULL AND ${t.slotKey} IS NULL AND ${t.zoneId} IS NULL AND ${t.goneBasis} IS NULL)`,
    ),
    check(
      "sim_item_holdings_zone_shape",
      sql`${t.locusKind} <> 'zone' OR (${t.zoneId} IS NOT NULL AND ${t.actorId} IS NULL AND ${t.slotKey} IS NULL AND ${t.containerItemId} IS NULL AND ${t.goneBasis} IS NULL)`,
    ),
    check(
      "sim_item_holdings_gone_shape",
      sql`${t.locusKind} <> 'gone' OR (${t.goneBasis} IS NOT NULL AND ${t.actorId} IS NULL AND ${t.slotKey} IS NULL AND ${t.containerItemId} IS NULL AND ${t.zoneId} IS NULL)`,
    ),
  ],
);

/**
 * E5.3 slice 3 item condition meters. Wear and
 * cleanliness ride the SAME fixed-point kernel `sim_body_meters` does —
 * this is an item-scoped mirror, not a reuse of that table: one row per item
 * × meter, value fixed-point (10 000 ≡ 1.0), `last_integrated_at` the last
 * MATERIAL write. Queries integrate analytically from here and never
 * persist, same partition-invariance property as bodies. Rows appear lazily
 * — the first condition-touching operation on a tracked item initializes
 * them (`item_condition_initialized`), there is no dedicated command.
 */
export const simItemConditionMeters = pgTable(
  "sim_item_condition_meters",
  {
    branchId: text("branch_id")
      .notNull()
      .references(() => simBranches.id, { onDelete: "cascade" }),
    itemId: text("item_id").notNull(),
    meterKey: text("meter_key").notNull(),
    valueFixedPoint: integer("value_fixed_point").notNull(),
    baselineFixedPoint: integer("baseline_fixed_point").notNull(),
    lastIntegratedAt: bigint("last_integrated_at", { mode: "number" }).notNull(),
    registryVersion: text("registry_version").notNull(),
    updatedSequence: bigint("updated_sequence", { mode: "number" }).notNull().default(0),
    updatedAt: updatedAt(),
  },
  (t) => [
    primaryKey({
      name: "sim_item_condition_meters_branch_item_meter_pk",
      columns: [t.branchId, t.itemId, t.meterKey],
    }),
    check(
      "sim_item_condition_meters_value_fixed_point_range",
      sql`${t.valueFixedPoint} >= 0 AND ${t.valueFixedPoint} <= 10000`,
    ),
    check(
      "sim_item_condition_meters_baseline_fixed_point_range",
      sql`${t.baselineFixedPoint} >= 0 AND ${t.baselineFixedPoint} <= 10000`,
    ),
    check(
      "sim_item_condition_meters_last_integrated_safe",
      sql`${t.lastIntegratedAt} >= 0 AND ${t.lastIntegratedAt} <= 9007199254740991`,
    ),
  ],
);

/**
 * E5.3 slice 3 item condition modifiers — the same modifier contract,
 * item-scoped, mirroring `sim_body_modifiers` minus `condition_id` AND
 * `visibility`: items have no categorical conditions in v1, so every
 * modifier is applied and retired directly (e.g. the
 * worn-window cleanliness modifier `buildWornWindowTransition` builds), and
 * every modifier this substrate ever creates is hard-coded `"obvious"`
 * visibility (see the registry doc comment in
 * `@/contracts/simulation/material-condition`) — so the column is dropped
 * and the pure `ItemConditionModifier.visibility` field is reconstructed as
 * the literal `"obvious"` at read time instead of persisted (mirrors
 * `item-condition-store.ts`'s `itemConditionModifierFromRow`/
 * `itemConditionModifierRowInsert`, the canonical row mappers). The
 * `(branch_id, item_id)` FK is DEFERRABLE INITIALLY DEFERRED — drizzle
 * cannot express deferrability (hand-edited in the migration, the 0069
 * `sim_item_holdings` precedent): a branch teardown cascades `sim_items` and
 * this table from the SAME `sim_branches` delete, and Postgres does not
 * order sibling cascades against each other.
 */
export const simItemConditionModifiers = pgTable(
  "sim_item_condition_modifiers",
  {
    branchId: text("branch_id")
      .notNull()
      .references(() => simBranches.id, { onDelete: "cascade" }),
    modifierId: text("modifier_id").notNull(),
    itemId: text("item_id").notNull(),
    meterKey: text("meter_key").notNull(),
    operation: jsonb("operation").$type<BodyModifierOperation>().notNull(),
    stackingGroup: text("stacking_group").notNull(),
    priority: integer("priority").notNull().default(0),
    validFrom: bigint("valid_from", { mode: "number" }).notNull(),
    validUntil: bigint("valid_until", { mode: "number" }),
    sourceEventId: text("source_event_id").notNull(),
    updatedSequence: bigint("updated_sequence", { mode: "number" }).notNull().default(0),
    updatedAt: updatedAt(),
  },
  (t) => [
    primaryKey({ name: "sim_item_condition_modifiers_branch_modifier_pk", columns: [t.branchId, t.modifierId] }),
    foreignKey({
      name: "sim_item_condition_modifiers_item_fk",
      columns: [t.branchId, t.itemId],
      foreignColumns: [simItems.branchId, simItems.itemId],
      // Drizzle cannot express FK deferrability — hand-edited in the migration
      // to DEFERRABLE INITIALLY DEFERRED (see the table doc comment above).
      // "no action" (not cascade), mirroring sim_item_holdings' three deferred
      // FKs: this row and its referenced sim_items row cascade from the SAME
      // sim_branches delete rather than one cascading the other directly.
    }).onDelete("no action"),
    index("sim_item_condition_modifiers_branch_item_meter_idx").on(t.branchId, t.itemId, t.meterKey),
    check(
      "sim_item_condition_modifiers_validity_order",
      sql`${t.validUntil} IS NULL OR ${t.validUntil} > ${t.validFrom}`,
    ),
  ],
);

/**
 * The per-item garment presentation and condition projection: the evented twin
 * of the `garment_blueprint` static above, holding everything about a worn
 * garment that CHANGES — closures, rolls, tucks and displacement
 * (`presentation`), and the wetness/cleanliness/crease/wear gradient with its
 * regional overrides, deposits and damage marks (`condition`). Both columns are
 * opaque JSONB parsed at the read boundary with
 * `garmentPresentationStateSchema` / `garmentConditionStateSchema`
 * (`garment-rows.ts`), the same shapes the character-chat garment store rides on.
 *
 * Rows appear lazily, exactly as the item-condition meters above do: an ABSENT
 * row is the neutral presentation plus the pristine condition, never an error
 * and never a degraded read. Cleanliness and wear are NOT owned here — they are
 * `sim_item_condition_meters` (item-condition-v1), integrated to the branch
 * clock and copied over this row's base vector on read, so there is exactly one
 * owner per channel.
 *
 * Placement follows `sim_item_holdings` rather than the condition tables: the
 * composite `(branch_id, item_id)` key to `sim_items` is a plain
 * ON DELETE CASCADE with no separate branch key, so a world teardown reaches
 * this table through ONE chain (`sim_branches` → `sim_items` → here) instead of
 * two sibling cascades Postgres would not order against each other — which is
 * what forces `sim_item_condition_modifiers` to be hand-edited DEFERRABLE.
 * `updated_sequence` identifies the event boundary that last changed the row.
 */
export const simItemGarmentState = pgTable(
  "sim_item_garment_state",
  {
    branchId: text("branch_id").notNull(),
    itemId: text("item_id").notNull(),
    /** `GarmentPresentationState` — closures, rolls, tucks, displacement. */
    presentation: jsonb("presentation").$type<unknown>().notNull(),
    /** `GarmentConditionState` — base gradient, region overrides, deposits, damage. */
    condition: jsonb("condition").$type<unknown>().notNull(),
    updatedSequence: bigint("updated_sequence", { mode: "number" }).notNull().default(0),
    updatedAt: updatedAt(),
  },
  (t) => [
    primaryKey({
      name: "sim_item_garment_state_branch_item_pk",
      columns: [t.branchId, t.itemId],
    }),
    foreignKey({
      name: "sim_item_garment_state_item_fk",
      columns: [t.branchId, t.itemId],
      foreignColumns: [simItems.branchId, simItems.itemId],
    }).onDelete("cascade"),
    check(
      "sim_item_garment_state_updated_sequence_safe",
      sql`${t.updatedSequence} >= 0 AND ${t.updatedSequence} <= 9007199254740991`,
    ),
  ],
);
