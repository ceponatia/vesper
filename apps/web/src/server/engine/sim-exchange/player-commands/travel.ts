import { and, eq } from "drizzle-orm";
import { log } from "@/server/log";
import { db, simCharacters } from "@/server/db";
import { CompositionFallbackCollector } from "../../composition-diagnostics";
import { drainBranchTo, noteDrainDiagnostics, settleStrandedInTransit, moveArrivalTarget } from "../time";
import { findStandingEngagement } from "../engagements";
import { readDurableSpaceBranch, submitDurableMoveActor } from "../../simulation/space-store";
import { runAccompanyTogether } from "../travel";
import { submitDurableEndEngagement } from "../../simulation/engagement-store";
import { writeWorldBeat } from "../../sim-beats";
import { zoneLabelFromKind } from "../../sim-surfaces";
import type { CommandOf, CommandExecution } from "./context";
import { type CommandHttpResult, respond, publicRefusal, httpError, httpOk } from "./responses";

export async function movePlayer(command: CommandOf<"move">, { sim, stepEnvelope }: CommandExecution): Promise<CommandHttpResult> {
  const outcome = await submitDurableMoveActor(
    {
      ...stepEnvelope("move"),
      type: "move_actor",
      payload: { actorId: sim.playerActorId, destinationZoneId: command.toZoneId, travelMode: "walk" },
    },
    { admitAtLockedVersion: true },
  );
  return respond(outcome);
}

export async function travelPlayer(command: CommandOf<"travel">, { sim, chatId, stepEnvelope, beatDedupeId }: CommandExecution): Promise<CommandHttpResult> {
  // Skip-style travel + graceful departure: if a scene stands, END it as a
  // CHOICE first (participant_choice — the lawful two-step advance_time
  // performs), so the move that follows fires no hard interrupt (an ended
  // scene holds no claim). Then submit the move and — on acceptance — drain
  // the clock to the journey's earliest arrival (the arrival trigger fires
  // inside the drain).
  const standing = await findStandingEngagement(sim.branchId, sim.playerActorId, sim.primaryActorId);
  let parted = false;
  if (standing.engagementId !== null) {
    const ended = await submitDurableEndEngagement(
      {
        ...stepEnvelope("travel-end"),
        type: "end_engagement",
        payload: { engagementId: standing.engagementId, reason: "participant_choice" },
      },
      { admitAtLockedVersion: true },
    );
    // Degrade to today's behavior on an unexpected end failure: the accepted
    // move still lawfully interrupts the standing scene — never block travel.
    if (ended.status === "accepted") parted = true;
    else log.warn("engine.sim.departure", "travel end-engagement not accepted; interrupt fallback", { chatId, status: ended.status });
  }
  const moveOutcome = await submitDurableMoveActor(
    {
      ...stepEnvelope("travel-move"),
      type: "move_actor",
      payload: { actorId: sim.playerActorId, destinationZoneId: command.toZoneId, travelMode: "walk" },
    },
    { admitAtLockedVersion: true },
  );
  if (moveOutcome.status === "rejected") return publicRefusal(moveOutcome);
  if (moveOutcome.status !== "accepted") {
    return httpError("sim_conflict", "the world moved; try again", 409);
  }
  const target = await moveArrivalTarget(sim.branchId, sim.playerActorId);
  const drain = await drainBranchTo(sim.branchId, target);
  // A5: a short travel drain is honest, never a 500 — the move committed. `arrived` reads the
  // ACTUAL settled loci, so a short drain that left the traveller in transit reports
  // `arrived: false` and the arrival settles on a later beat (see also A7's arrival check).
  const travelFallbacks = new CompositionFallbackCollector(chatId);
  noteDrainDiagnostics(travelFallbacks, "travel", drain);
  const settled = await readDurableSpaceBranch(sim.branchId);
  // A7 arrival check: reuse the settled read; a still-in-transit player is recorded and a
  // durable job is escalated to finish reaching the arrival (never a stuck character).
  await settleStrandedInTransit({
    fallbacks: travelFallbacks,
    site: "travel",
    space: settled,
    actorIds: [sim.playerActorId],
    chatId,
  });
  const arrived = settled.loci.some(
    (locus) => locus.actorId === sim.playerActorId && locus.kind === "at" && locus.zoneId === command.toZoneId,
  );
  // The landing leaves ONE durable "You walk to …" beat in the transcript,
  // phrased with the parting when a scene was ended. The destination label
  // resolves through the SAME kind→noun seam the world card uses — never a
  // raw id.
  const destKind = settled.zones.find((zone) => zone.id === command.toZoneId)?.kind ?? "";
  await writeWorldBeat({
    chatId,
    branchId: sim.branchId,
    kind: "traveled",
    destinationLabel: zoneLabelFromKind(command.toZoneId, destKind),
    parted,
    fallbacks: travelFallbacks.codes(),
    dedupeId: beatDedupeId,
  });
  return httpOk({ status: "traveled", toStorySecond: drain.reachedStorySecond, arrived, drainShort: !drain.converged });
}

export async function moveTogether(command: CommandOf<"move_together">, { sim, chatId, userId, stepEnvelope, beatDedupeId }: CommandExecution): Promise<CommandHttpResult> {
  // Walk-with-me (command-integrity A4): ONE atomic `move_together` command
  // (decide inside the locked view + scene-end grace + one shared journey +
  // one arrival) — the pair can no longer be stranded mid-move. A decline /
  // refusal returns the public refusal face at 200 so the card reads it; a landing
  // refreshes the world + transcript. The command id + world beat carry
  // request-derived deterministic ids so a retry replays instead of moving twice.
  const [primary] = await db()
    .select({ name: simCharacters.name })
    .from(simCharacters)
    .where(and(eq(simCharacters.branchId, sim.branchId), eq(simCharacters.characterId, sim.primaryActorId)))
    .limit(1);
  const outcome = await runAccompanyTogether({
    chatId,
    userId,
    branchId: sim.branchId,
    playerActorId: sim.playerActorId,
    primaryActorId: sim.primaryActorId,
    primaryName: primary?.name ?? "They",
    toZoneId: command.toZoneId,
    // C15: the chip path has no reply to attach codes to; the collector stamps them on the
    // beat runAccompanyTogether writes, and records the durable events rows.
    fallbacks: new CompositionFallbackCollector(chatId),
    commandId: stepEnvelope("move-together").id,
    beatDedupeId,
  });
  if (outcome.status === "declined") {
    return httpOk({ status: "rejected", code: "accompany_declined", publicReason: outcome.publicReason, legalAlternatives: outcome.legalAlternatives });
  }
  if (outcome.status === "rejected") {
    return httpOk({ status: "rejected", code: outcome.code, publicReason: outcome.publicReason, legalAlternatives: outcome.legalAlternatives });
  }
  if (outcome.status === "not_copresent") {
    return httpOk({
      status: "rejected",
      code: "not_copresent",
      publicReason: `${primary?.name ?? "They"} isn't here to walk with you.`,
      legalAlternatives: [],
    });
  }
  return httpOk({ status: outcome.status, toStorySecond: outcome.toStorySecond, arrived: outcome.arrived });
}
