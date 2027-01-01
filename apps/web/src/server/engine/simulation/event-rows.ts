import { and, asc, eq, gt } from "drizzle-orm";
import { simulationBranchEventSchema, type SimulationBranchEvent } from "@vesper/simulation-core/contracts/branching";
import { simEvents } from "@/server/db";
import type { SimTx } from "./trigger-projector";

type EventRow = Readonly<typeof simEvents.$inferSelect>;
export type AppendedEventRows = readonly EventRow[];

/**
 * Read the immutable rows appended since the pre-command head, in ledger order.
 * Command consumers may filter this batch but must read mutable observations and
 * projections in their existing transaction order.
 */
export async function readAppendedEventRows(
  tx: SimTx,
  branch: { id: string; headSequence: number },
): Promise<AppendedEventRows> {
  const rows = await tx.select().from(simEvents)
    .where(and(eq(simEvents.branchId, branch.id), gt(simEvents.sequence, branch.headSequence)))
    .orderBy(asc(simEvents.sequence));
  return Object.freeze(rows);
}

/** Parse one sim_events row back into the typed branch-event union. */
export function branchEventFromRow(row: EventRow): SimulationBranchEvent {
  return simulationBranchEventSchema.parse({
    id: row.id,
    worldId: row.worldId,
    branchId: row.branchId,
    sequence: row.sequence,
    storySecond: row.storySecond,
    type: row.type,
    schemaVersion: row.schemaVersion,
    rulesetVersion: row.rulesetVersion,
    ...(row.derivationVersion ? { derivationVersion: row.derivationVersion } : {}),
    ...(row.commandId ? { commandId: row.commandId } : {}),
    ...(row.causationId ? { causationId: row.causationId } : {}),
    correlationId: row.correlationId,
    actorIds: row.actorIds,
    entityIds: row.entityIds,
    ...(row.locationId ? { locationId: row.locationId } : {}),
    recordedAtWallClock: row.recordedAt.toISOString(),
    payload: row.payload,
  });
}
