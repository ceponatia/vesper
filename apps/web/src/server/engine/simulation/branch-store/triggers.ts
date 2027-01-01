import { eq } from "drizzle-orm";
import type { SimulationBranchEvent } from "@vesper/simulation-core/contracts/branching";
import { schedulerDerivationVersion } from "@vesper/simulation-core/contracts/scheduler";
import { simTriggers } from "@/server/db";
import { applyTriggerScheduledEvent, type SimTx } from "../trigger-projector";
import type { ForkReplayCut } from "./replay-input";
import type { ReplayedTriggerLedgerEntry } from "@vesper/simulation-core/replay";

export async function materializeForkTriggers(
  tx: SimTx,
  cut: ForkReplayCut,
  worldId: string,
  triggers: readonly ReplayedTriggerLedgerEntry[],
  now: Date,
): Promise<{ pendingTriggerIds: string[]; completedTriggerIds: string[] }> {
  const { childBranchId, inherited } = cut;

  // Re-create triggers by replaying their setting events (R1). An alarm
  // whose firing is already part of inherited history is recorded completed,
  // never re-armed — replaying is not a reroll.
  const pendingTriggerIds: string[] = [];
  const completedTriggerIds: string[] = [];
  const eventById = new Map<string, SimulationBranchEvent>(
    inherited.map((event) => [event.id, event]),
  );
  for (const entry of triggers) {
    const settingEvent = eventById.get(entry.scheduledByEventId);
    if (!settingEvent || settingEvent.type !== "trigger_scheduled") {
      throw new Error("Replayed trigger ledger references a missing setting event");
    }
    const trigger = await applyTriggerScheduledEvent(tx, settingEvent, {
      branchId: childBranchId,
      worldId,
    });
    if (entry.firedByCommandId) {
      await tx
        .update(simTriggers)
        .set({
          state: "completed",
          resultCommandId: entry.firedByCommandId,
          derivationVersion: schedulerDerivationVersion,
          completedAt: now,
          updatedAt: now,
        })
        .where(eq(simTriggers.id, trigger.id));
      completedTriggerIds.push(trigger.id);
    } else {
      pendingTriggerIds.push(trigger.id);
    }
  }

  return { pendingTriggerIds, completedTriggerIds };
}
