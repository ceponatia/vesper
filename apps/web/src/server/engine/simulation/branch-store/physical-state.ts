import { eq } from "drizzle-orm";
import {
  isBodyEvent,
  isItemConditionEvent,
  isItemGarmentEvent,
} from "@vesper/simulation-core/contracts/branching";
import { emptyBodiesSeed, replayBodiesHistory } from "@vesper/simulation-core/bodies";
import {
  emptyItemGarmentStateSeed,
  replayItemGarmentStateHistory,
} from "@vesper/simulation-core/garments";
import {
  emptyItemConditionSeed,
  replayItemConditionHistory,
} from "@vesper/simulation-core/material-condition";
import {
  simBodyConditions,
  simBodyMeters,
  simBodyModifiers,
  simBodyRhythms,
  simItemConditionMeters,
  simItemConditionModifiers,
} from "@/server/db";
import { bodyConditionRowInsert, bodyMeterRowInsert, bodyModifierRowInsert } from "../body-rows";
import { itemConditionMeterRowInsert, itemConditionModifierRowInsert } from "../item-condition-store";
import { upsertItemGarmentStateRow } from "../garment-rows";
import type { SimTx } from "../trigger-projector";
import type { ForkReplayCut } from "./replay-input";

export async function materializeForkPhysicalState(
  tx: SimTx,
  cut: ForkReplayCut,
  parentBranchId: string,
): Promise<void> {
  const { childBranchId, inherited, rootOriginStorySecond } = cut;

  // E5.2 rhythm rows copy over as authored statics, like action
  // definitions — a child lives the same daily life until re-authored.
  const parentRhythmRows = await tx
    .select()
    .from(simBodyRhythms)
    .where(eq(simBodyRhythms.branchId, parentBranchId));
  if (parentRhythmRows.length > 0) {
    await tx.insert(simBodyRhythms).values(
      parentRhythmRows.map((row) => ({
        branchId: childBranchId,
        actorId: row.actorId,
        kind: row.kind,
        startMinuteOfDay: row.startMinuteOfDay,
        endMinuteOfDay: row.endMinuteOfDay,
      })),
    );
  }

  // E5.1 bodies: fully evented — replay from the empty seed. Meter values
  // re-land on their last MATERIAL write; pending threshold and expiry
  // alarms re-arm or complete through the shared trigger ledger above.
  const childBodies = replayBodiesHistory({
    seed: emptyBodiesSeed(childBranchId, rootOriginStorySecond),
    events: inherited,
  });
  const bodySequenceByActor = new Map<string, number>();
  for (const event of inherited) {
    if (isBodyEvent(event)) bodySequenceByActor.set(event.payload.actorId, event.sequence);
  }
  if (childBodies.meters.length > 0) {
    await tx.insert(simBodyMeters).values(
      childBodies.meters.map((meter) =>
        bodyMeterRowInsert(childBranchId, meter, bodySequenceByActor.get(meter.actorId) ?? 0),
      ),
    );
  }
  if (childBodies.conditions.length > 0) {
    await tx.insert(simBodyConditions).values(
      childBodies.conditions.map((condition) =>
        bodyConditionRowInsert(childBranchId, condition, bodySequenceByActor.get(condition.actorId) ?? 0),
      ),
    );
  }
  if (childBodies.modifiers.length > 0) {
    await tx.insert(simBodyModifiers).values(
      childBodies.modifiers.map((modifier) =>
        bodyModifierRowInsert(childBranchId, modifier, bodySequenceByActor.get(modifier.actorId) ?? 0),
      ),
    );
  }

  // E5.3 slice 3 item condition: fully evented, its own projection
  // — replay from the empty seed, exactly like bodies. Meter values re-land
  // on their last MATERIAL write; pending `item_condition_threshold_due`
  // alarms re-arm or complete through the SAME shared trigger ledger above
  // (`replay.triggers`/`applyTriggerScheduledEvent` key off the trigger-kind
  // union generically — nothing here special-cases item-condition triggers,
  // and `lib/simulation/replay.ts` already tracks this kind's retirement
  // alongside body thresholds, so a child's pending alarm re-arms for free).
  const childItemConditions = replayItemConditionHistory({
    seed: emptyItemConditionSeed(childBranchId, rootOriginStorySecond),
    events: inherited,
  });
  const itemConditionSequenceByItem = new Map<string, number>();
  for (const event of inherited) {
    if (isItemConditionEvent(event)) itemConditionSequenceByItem.set(event.payload.itemId, event.sequence);
  }
  if (childItemConditions.meters.length > 0) {
    await tx.insert(simItemConditionMeters).values(
      childItemConditions.meters.map((meter) =>
        itemConditionMeterRowInsert(
          childBranchId,
          meter,
          itemConditionSequenceByItem.get(meter.itemId) ?? 0,
        ),
      ),
    );
  }
  if (childItemConditions.modifiers.length > 0) {
    await tx.insert(simItemConditionModifiers).values(
      childItemConditions.modifiers.map((modifier) =>
        itemConditionModifierRowInsert(
          childBranchId,
          modifier,
          itemConditionSequenceByItem.get(modifier.itemId) ?? 0,
        ),
      ),
    );
  }

  // #296 garment state: fully evented, its own projection — replay from the
  // empty seed, exactly like bodies and item condition. Nothing is COPIED
  // from the parent's rows (the #295 seed block above says so where the
  // statics are copied): the presentation and condition a child inherits are
  // whatever its inherited events say they are, which is the only way a fork
  // taken mid-scene can diverge correctly when the two branches then dress
  // differently.
  //
  // Each event carries the garment's whole post-state, so the fold is a
  // re-application and never a re-reduction — the blueprint static, the
  // material coefficients and the reducer itself are not consulted here, and
  // a later edit to any of them cannot re-dress a forked world.
  //
  // Written through `upsertItemGarmentStateRow`, the row layer's single write
  // path, rather than a batch insert: one writer for one table is what keeps
  // the live command lane and this rebuild from drifting apart, and a branch
  // holds a handful of operated-on garments, not a table's worth.
  const childGarmentState = replayItemGarmentStateHistory({
    seed: emptyItemGarmentStateSeed(childBranchId, rootOriginStorySecond),
    events: inherited,
  });
  const garmentSequenceByItem = new Map<string, number>();
  for (const event of inherited) {
    if (isItemGarmentEvent(event)) garmentSequenceByItem.set(event.payload.itemId, event.sequence);
  }
  for (const entry of childGarmentState.items) {
    await upsertItemGarmentStateRow(
      tx,
      childBranchId,
      entry.itemId,
      entry.presentation,
      entry.condition,
      garmentSequenceByItem.get(entry.itemId) ?? 0,
    );
  }
}
