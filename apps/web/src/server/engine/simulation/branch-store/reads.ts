import { and, asc, eq, inArray, lte, or } from "drizzle-orm";
import type { SimulationBranchEvent } from "@vesper/simulation-core/contracts/branching";
import { worldBranchIdSchema } from "@vesper/simulation-core/contracts/identity";
import {
  materialsProjectionSchema,
  type MaterialsProjection,
} from "@vesper/simulation-core/contracts/materials";
import { sortMaterialsProjection } from "@vesper/simulation-core/materials";
import {
  composeAncestryEventBounds,
  itemHoldingsAtSequence,
  type BranchAncestryNode,
  type BranchEventRange,
} from "@vesper/simulation-core/replay";
import {
  db,
  simBranches,
  simCharacters,
  simEvents,
  simItemHoldings,
  simItems,
  simWorlds,
  type Db,
} from "@/server/db";
import { branchEventFromRow } from "../event-rows";
import { garmentBlueprintColumn, itemLocusFromHoldingRow } from "../material-rows";
import type { SimTx } from "../trigger-projector";

/**
 * A pathological fork chain lengthens every ancestry walk; snapshots blunt the
 * cost but a hard ceiling keeps a runaway chain a loud error instead of a slow
 * query storm.
 */
const maxAncestryDepth = 256;

type BranchRow = typeof simBranches.$inferSelect;

export interface BranchAncestry {
  /** Branch rows child-first; the last row is the root. */
  rows: BranchRow[];
  chain: BranchAncestryNode[];
  ranges: BranchEventRange[];
  worldId: string;
  /** The story clock at world creation — the root's recorded origin. */
  rootOriginStorySecond: number;
}

/** Walk the parent chain (R4). Every branch-scoped read starts here. */
export async function loadBranchAncestry(
  executor: Pick<SimTx, "select">,
  rawBranchId: string,
): Promise<BranchAncestry> {
  const branchId = worldBranchIdSchema.parse(rawBranchId);
  const rows: BranchRow[] = [];
  const visited = new Set<string>();
  let cursor: string | null = branchId;
  while (cursor) {
    if (visited.has(cursor)) throw new Error("Simulation branch ancestry contains a cycle");
    if (rows.length >= maxAncestryDepth) {
      throw new Error(`Simulation branch ancestry exceeds ${maxAncestryDepth} levels`);
    }
    visited.add(cursor);
    const [row] = await executor.select().from(simBranches).where(eq(simBranches.id, cursor)).limit(1);
    if (!row) {
      throw new Error(rows.length === 0 ? "Simulation branch not found" : "Simulation branch ancestry is broken");
    }
    rows.push(row);
    cursor = row.parentBranchId;
  }
  const chain = rows.map((row) => ({ branchId: row.id, forkSequence: row.forkSequence }));
  const root = rows.at(-1);
  if (!root) throw new Error("Simulation branch not found");
  return {
    rows,
    chain,
    ranges: composeAncestryEventBounds(chain),
    worldId: root.worldId,
    rootOriginStorySecond: root.originStorySecond,
  };
}

export interface ReadBranchAncestryEventsOptions {
  /** Global upper sequence bound applied on top of every ancestry range. */
  throughSequence?: number;
  /** Exact-sequence point lookup. */
  atSequence?: number;
  types?: readonly string[];
}

/**
 * The R4 read helper: a branch's logical event stream is its own rows plus
 * each ancestor's rows bounded by the fork chain. Call sites cannot forget the
 * bound because the bound is not theirs to supply.
 */
export async function readBranchAncestryEvents(
  executor: SimTx,
  ancestry: BranchAncestry,
  options: ReadBranchAncestryEventsOptions = {},
): Promise<SimulationBranchEvent[]> {
  const segments = ancestry.ranges.map((range) => {
    const maxSequence =
      options.throughSequence === undefined
        ? range.maxSequence
        : Math.min(range.maxSequence, options.throughSequence);
    return and(eq(simEvents.branchId, range.branchId), lte(simEvents.sequence, maxSequence));
  });
  const rows = await executor
    .select()
    .from(simEvents)
    .where(
      and(
        or(...segments),
        options.atSequence === undefined ? undefined : eq(simEvents.sequence, options.atSequence),
        options.types === undefined ? undefined : inArray(simEvents.type, [...options.types]),
      ),
    )
    .orderBy(asc(simEvents.sequence));
  return rows.map(branchEventFromRow);
}

export interface DurableBranchState {
  projection: MaterialsProjection;
  /** The branch's full logical event stream, ancestry-bounded, ordered. */
  events: SimulationBranchEvent[];
  ancestry: BranchAncestry;
}

/** Assemble the live typed projection and event stream inside a caller's transaction. */
export async function assembleBranchState(tx: SimTx, ancestry: BranchAncestry): Promise<DurableBranchState> {
  const branch = ancestry.rows[0];
  if (!branch) throw new Error("Simulation branch not found");
  const worldRows = await tx
    .select({ rulesetVersion: simWorlds.rulesetVersion })
    .from(simWorlds)
    .where(eq(simWorlds.id, ancestry.worldId))
    .limit(1);
  const actorRows = await tx
    .select()
    .from(simCharacters)
    .where(eq(simCharacters.branchId, branch.id))
    .orderBy(asc(simCharacters.characterId));
  const itemRows = await tx
    .select({
      itemId: simItems.itemId,
      name: simItems.name,
      materialKindKey: simItems.materialKindKey,
      ownerActorId: simItems.ownerActorId,
      containerCapacityCount: simItems.containerCapacityCount,
      containerAccess: simItems.containerAccess,
      conditionTracked: simItems.conditionTracked,
      garmentBlueprint: simItems.garmentBlueprint,
      locusKind: simItemHoldings.locusKind,
      locusActorId: simItemHoldings.actorId,
      slotKey: simItemHoldings.slotKey,
      containerItemId: simItemHoldings.containerItemId,
      zoneId: simItemHoldings.zoneId,
      goneBasis: simItemHoldings.goneBasis,
    })
    .from(simItems)
    .innerJoin(
      simItemHoldings,
      and(eq(simItemHoldings.branchId, simItems.branchId), eq(simItemHoldings.itemId, simItems.itemId)),
    )
    .where(eq(simItems.branchId, branch.id))
    .orderBy(asc(simItems.itemId));
  const events = await readBranchAncestryEvents(tx, ancestry);

  const world = worldRows[0];
  if (!world) throw new Error("Simulation world not found");

  const projection = materialsProjectionSchema.parse({
    worldId: branch.worldId,
    branchId: branch.id,
    rulesetVersion: world.rulesetVersion,
    version: branch.version,
    headSequence: branch.headSequence,
    storySecond: branch.storySecond,
    actors: actorRows.map((row) => ({ id: row.characterId, name: row.name })),
    items: itemRows.map((row) => {
      const garmentBlueprint = garmentBlueprintColumn(row.garmentBlueprint);
      return {
        id: row.itemId,
        name: row.name,
        ...(row.materialKindKey !== null ? { materialKindKey: row.materialKindKey } : {}),
        ownerActorId: row.ownerActorId,
        ...(row.containerCapacityCount !== null && row.containerAccess !== null
          ? { container: { capacityCount: row.containerCapacityCount, access: row.containerAccess } }
          : {}),
        /** Whether this item carries item-condition (wear/cleanliness) meters. */
        conditionTracked: row.conditionTracked,
        // Omitted rather than nulled when the column is empty or unreadable, so
        // a branch with no garments hashes exactly as it did before the column
        // existed (`garmentBlueprintColumn` explains why a bad value drops).
        ...(garmentBlueprint === undefined ? {} : { garmentBlueprint }),
        locus: itemLocusFromHoldingRow({
          locusKind: row.locusKind,
          actorId: row.locusActorId,
          slotKey: row.slotKey,
          containerItemId: row.containerItemId,
          zoneId: row.zoneId,
          goneBasis: row.goneBasis,
        }),
      };
    }),
  });

  return { projection, events, ancestry };
}

/** Load the current typed projection and ancestry-bounded events without a write lock. */
export async function readDurableBranchState(
  rawBranchId: string,
  database: Db = db(),
): Promise<DurableBranchState> {
  return database.transaction(
    async (tx) => {
      const ancestry = await loadBranchAncestry(tx, rawBranchId);
      return assembleBranchState(tx, ancestry);
    },
    { isolationLevel: "repeatable read", accessMode: "read only" },
  );
}

/**
 * The world-creation state a replay starts from, reverse-derived because the
 * seed step itself is not an event (R3): statics are immutable copies,
 * and each item's origin is where its earliest recorded transfer found it.
 * The child identity is stamped so replayed state belongs to the reader.
 *
 * E5.4 slice 2: an item created mid-branch by `item_instantiated_from_promotion`
 * did NOT exist at sequence 0 — reverse-deriving it into the origin seed would
 * carry it into every child, including one forked BEFORE the promotion, where
 * `applyMaterialEvent`'s double-instantiation guard would then throw the
 * moment forward replay reached that event. Excluding promoted items from the
 * seed is safe: a fork AT OR AFTER the promotion still gets the item, because
 * its instantiating event is then part of `inherited` and
 * `replayBranchHistory`'s forward fold re-adds it through the same new case.
 *
 * E6.4: actors materialized mid-branch by `actor_materialized_from_aggregate`
 * get the identical treatment — excluded from the seed, re-added by the
 * forward fold, so a fork BEFORE the promotion carries neither the actor nor
 * a phantom locus.
 */
export function seedProjectionForReplay(input: {
  branchId: string;
  state: DurableBranchState;
}): MaterialsProjection {
  const { projection } = input.state;
  const promotedItemIds = new Set(
    input.state.events
      .filter((event) => event.type === "item_instantiated_from_promotion")
      .map((event) => event.payload.item.id),
  );
  const materializedActorIds = new Set(
    input.state.events
      .filter((event) => event.type === "actor_materialized_from_aggregate")
      .map((event) => event.payload.actorId),
  );
  // Actor names are mutable once a player imports a change. The first
  // such event records the original seed name, just as the first move
  // records an item's original locus. Forward replay applies later names.
  const seedActorNames = new Map<string, string>();
  for (const event of input.state.events) {
    if (event.type === "world_character_profile_imported" && !seedActorNames.has(event.payload.actorId)) {
      seedActorNames.set(event.payload.actorId, event.payload.previousName);
    }
  }
  const preExistingItems = projection.items.filter((item) => !promotedItemIds.has(item.id));
  const currentHoldings = new Map(preExistingItems.map((item) => [item.id, item.locus]));
  const seedHoldings = itemHoldingsAtSequence(currentHoldings, input.state.events, 0);
  return sortMaterialsProjection(
    materialsProjectionSchema.parse({
      worldId: projection.worldId,
      branchId: input.branchId,
      rulesetVersion: projection.rulesetVersion,
      version: 0,
      headSequence: 0,
      storySecond: input.state.ancestry.rootOriginStorySecond,
      actors: projection.actors
        .filter((actor) => !materializedActorIds.has(actor.id))
        .map((actor) => ({ ...actor, name: seedActorNames.get(actor.id) ?? actor.name })),
      items: preExistingItems.map((item) => ({
        ...item,
        locus: seedHoldings.get(item.id) ?? item.locus,
      })),
    }),
  );
}
