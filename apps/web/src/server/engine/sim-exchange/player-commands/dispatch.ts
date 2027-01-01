import { and, eq } from "drizzle-orm";
import { composeSimulationId } from "@vesper/simulation-core/contracts/identity";
import { db, simCharacters, simItemHoldings, simItems } from "@/server/db";
import { findStandingEngagement } from "../engagements";
import { submitDurableEndEngagement } from "../../simulation/engagement-store";
import { submitDurableTransferItem } from "../../simulation/material-store";
import { writeWorldBeat } from "../../sim-beats";
import { simPlayerEnvelope, type CommandContext, type CommandOf, type CommandExecution } from "./context";
import { type CommandHttpResult, httpOk, respond, publicRefusal, httpError } from "./responses";
import { movePlayer, travelPlayer, moveTogether } from "./travel";
import { startActivity, advanceTime, doActivity } from "./time-and-activities";

/**
 * Resolve one command to its HTTP result. Every mutating step derives its
 * envelope id from the client request key (`sim-command:<chat>:<request>:<step>`)
 * so the command-runner replays a duplicate instead of minting a fresh id, and the
 * one world beat it may write carries the same request-derived id so a retry
 * dedupes it at the insert. Runs under the chat_exchange lock (held by the caller before admission).
 */
export async function resolveCommand(ctx: CommandContext): Promise<CommandHttpResult> {
  const { sim, chatId, userId, command, requestId, startedStorySecond } = ctx;
  const stepEnvelope = (step: string) =>
    simPlayerEnvelope(sim, userId, composeSimulationId("sim-command", [chatId, requestId, step]));
  // One beat per command; keyed on the request so a re-execution writes exactly one.
  const beatDedupeId = composeSimulationId("world-beat", [chatId, requestId]);

  const execution: CommandExecution = { sim, chatId, userId, startedStorySecond, stepEnvelope, beatDedupeId };
  switch (command.kind) {
    case "move":
      return movePlayer(command, execution);
    case "end_scene":
      return endScene(execution);
    case "give_item":
      return giveItem(command, execution);
    case "start_activity":
      return startActivity(command, execution);
    case "advance_time":
      return advanceTime(command, execution);
    case "travel":
      return travelPlayer(command, execution);
    case "move_together":
      return moveTogether(command, execution);
    case "do_activity":
      return doActivity(command, execution);
  }
}

async function endScene({ sim, chatId, stepEnvelope, beatDedupeId }: CommandExecution): Promise<CommandHttpResult> {
  // Engagement identity belongs to the actor pair, not the chat: end the
  // scene they are ACTUALLY in (whichever chat or tool opened it).
  const standing = await findStandingEngagement(sim.branchId, sim.playerActorId, sim.primaryActorId);
  if (standing.engagementId === null) {
    return httpOk(
      { status: "rejected", code: "no_open_scene", publicReason: "There is no open scene to end.", legalAlternatives: [] },
      409,
    );
  }
  const outcome = await submitDurableEndEngagement(
    {
      ...stepEnvelope("end"),
      type: "end_engagement",
      payload: { engagementId: standing.engagementId, reason: "participant_choice" },
    },
    { admitAtLockedVersion: true },
  );
  // An explicitly-ended scene leaves a durable transcript beat (a
  // skip folds its own scene close into the time-passes beat instead).
  if (outcome.status === "accepted") {
    await writeWorldBeat({ chatId, branchId: sim.branchId, kind: "scene_ended", dedupeId: beatDedupeId });
  }
  return respond(outcome);
}

async function giveItem(command: CommandOf<"give_item">, { sim, chatId, stepEnvelope, beatDedupeId }: CommandExecution): Promise<CommandHttpResult> {
  const [holding] = await db()
    .select({ locusKind: simItemHoldings.locusKind, actorId: simItemHoldings.actorId, name: simItems.name })
    .from(simItemHoldings)
    .innerJoin(
      simItems,
      and(eq(simItems.branchId, simItemHoldings.branchId), eq(simItems.itemId, simItemHoldings.itemId)),
    )
    .where(and(eq(simItemHoldings.branchId, sim.branchId), eq(simItemHoldings.itemId, command.itemId)))
    .limit(1);
  if (!holding || holding.locusKind !== "held" || holding.actorId !== sim.playerActorId) {
    // The public refusal face at 200 (matching travel) so the card renders it.
    return httpOk({ status: "rejected", code: "not_held", publicReason: "You are not holding that.", legalAlternatives: [] });
  }
  // The transfer resolver enforces giver/receiver co-location itself (the
  // destination's root zone — the primary's zone — must equal the player's),
  // so an absent primary yields `root_not_colocated` "That destination is not
  // within reach." — no route-level co-location precheck needed. The card
  // also disables the affordance when the primary is away.
  const outcome = await submitDurableTransferItem(
    {
      ...stepEnvelope("give"),
      type: "transfer_item",
      schemaVersion: 2,
      payload: {
        actorId: sim.playerActorId,
        itemId: command.itemId,
        fromLocus: { kind: "held", actorId: sim.playerActorId },
        toLocus: { kind: "held", actorId: sim.primaryActorId },
      },
    },
    { admitAtLockedVersion: true },
  );
  if (outcome.status === "rejected") return publicRefusal(outcome);
  if (outcome.status !== "accepted") return httpError("sim_conflict", "the world moved; try again", 409);
  // The handoff leaves a durable "You hand … " beat, named through
  // the primary + the item's own display name (never a raw id).
  const [primary] = await db()
    .select({ name: simCharacters.name })
    .from(simCharacters)
    .where(and(eq(simCharacters.branchId, sim.branchId), eq(simCharacters.characterId, sim.primaryActorId)))
    .limit(1);
  await writeWorldBeat({
    chatId,
    branchId: sim.branchId,
    kind: "gave_item",
    ...(primary ? { recipientName: primary.name } : {}),
    itemName: holding.name,
    dedupeId: beatDedupeId,
  });
  return httpOk({ status: "gave" });
}
