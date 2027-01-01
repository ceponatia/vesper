import { and, eq } from "drizzle-orm";
import { parseOr } from "@/lib/parse";
import { simulationActionDefinitionSchema } from "@vesper/simulation-core/contracts/activities";
import { deriveActivityId } from "@vesper/simulation-core/activities";
import { actionChipLabel } from "@vesper/simulation-core/world-read";
import { db, simActionDefinitions, simBranches } from "@/server/db";
import { CompositionFallbackCollector } from "../../composition-diagnostics";
import { drainBranchTo, noteDrainDiagnostics } from "../time";
import { findStandingEngagement } from "../engagements";
import { readDurableActivities, submitDurableStartActivity } from "../../simulation/activity-store";
import { runSkipWithEscalation } from "../../sim-time-jobs";
import { submitDurableEndEngagement } from "../../simulation/engagement-store";
import { writeWorldBeat } from "../../sim-beats";
import type { CommandOf, CommandExecution } from "./context";
import { type CommandHttpResult, respond, httpError, httpOk, publicRefusal } from "./responses";

export async function startActivity(command: CommandOf<"start_activity">, { sim, stepEnvelope }: CommandExecution): Promise<CommandHttpResult> {
  const outcome = await submitDurableStartActivity(
    {
      ...stepEnvelope("start"),
      type: "start_activity",
      payload: {
        actorId: sim.playerActorId,
        actionDefinitionId: command.actionDefinitionId,
        ...(command.targetActorId === undefined ? {} : { targetActorId: command.targetActorId }),
      },
    },
    { admitAtLockedVersion: true },
  );
  return respond(outcome);
}

export async function advanceTime(command: CommandOf<"advance_time">, { sim, chatId, startedStorySecond, stepEnvelope, beatDedupeId }: CommandExecution): Promise<CommandHttpResult> {
  // A skip wraps the standing scene first (the legacy "Later →" semantics:
  // the conversation ends, the player picks up after the gap), then drains
  // the bounded advance the storyteller `advance` already uses.
  const standing = await findStandingEngagement(sim.branchId, sim.playerActorId, sim.primaryActorId);
  if (standing.engagementId !== null) {
    const ended = await submitDurableEndEngagement(
      {
        ...stepEnvelope("advance-end"),
        type: "end_engagement",
        payload: { engagementId: standing.engagementId, reason: "participant_choice" },
      },
      { admitAtLockedVersion: true },
    );
    // The error envelope (not respond's refusal shape) so the skip toast can
    // show the public reason through the ordinary client error path.
    if (ended.status === "rejected") return httpError(ended.code, ended.publicReason, 409);
    if (ended.status !== "accepted") return httpError("sim_conflict", "the world moved; try again", 409);
  }
  const [branch] = await db()
    .select({ worldId: simBranches.worldId })
    .from(simBranches)
    .where(eq(simBranches.id, sim.branchId))
    .limit(1);
  if (!branch) return httpError("not_found", "world branch not found", 404);
  // Anchor the target to the clock at request START, not the live clock — a
  // crash-remnant re-execution then lands the SAME absolute target instead of
  // advancing a second time (`advance_time` is the one relative-target command).
  const target = startedStorySecond + command.minutes * 60;
  // A5: NEVER a 500 after the clock committed, and no dead request grinding a 30-day
  // drain. A bounded fast path finishes short skips in-request; a long skip hands its remainder
  // to a durable, server-owned job (which writes the landing beat on completion) and returns
  // `catchingUp` so the client shows staged progress until the world settles.
  const skip = await runSkipWithEscalation({
    worldId: branch.worldId,
    branchId: sim.branchId,
    chatId,
    targetStorySecond: target,
  });
  const skipFallbacks = new CompositionFallbackCollector(chatId);
  if (skip.terminalFailures > 0) {
    skipFallbacks.note({
      site: "advance_time",
      code: "trigger_failed",
      detail: `${skip.terminalFailures} poison trigger(s) in the fast path`,
    });
  }
  if (skip.status === "completed") {
    // The skip finished in-request: land the "Time passes — it's now …" beat now (the wrapped
    // standing scene folds into this one beat, never a second).
    await writeWorldBeat({ chatId, branchId: sim.branchId, kind: "time_skipped", fallbacks: skipFallbacks.codes(), dedupeId: beatDedupeId });
    return httpOk({ status: "advanced", toStorySecond: skip.reachedStorySecond, drainShort: false, catchingUp: false });
  }
  // Catching up: the durable job owns the landing beat; the client polls the world/job status.
  return httpOk({ status: "advanced", toStorySecond: skip.reachedStorySecond, drainShort: true, catchingUp: true });
}

export async function doActivity(command: CommandOf<"do_activity">, { sim, chatId, stepEnvelope, beatDedupeId }: CommandExecution): Promise<CommandHttpResult> {
  // Skip-style activity: submit the player's
  // start_activity, then — on acceptance — drain the clock through the
  // activity's duration. Completion is trigger-scheduled AT start
  // (activity-store schedules the completion trigger at expectedCompleteAt),
  // so the drain fires it; the route never submits complete_activity itself.
  const activityEnvelope = stepEnvelope("activity-start");
  const outcome = await submitDurableStartActivity(
    {
      ...activityEnvelope,
      type: "start_activity",
      payload: { actorId: sim.playerActorId, actionDefinitionId: command.actionDefinitionId },
    },
    { admitAtLockedVersion: true },
  );
  // A claim conflict (e.g. resting mid-scene) surfaces here as the public
  // refusal face at 200 — the card renders it through the same
  // `publicRefusal` surface travel uses.
  if (outcome.status === "rejected") return publicRefusal(outcome);
  if (outcome.status !== "accepted") return httpError("sim_conflict", "the world moved; try again", 409);
  // The started activity's id is deterministic from this command; read its
  // expectedCompleteAt to know how far to drain (mirrors travel reading the
  // journey's earliestArrivalAt).
  const activityId = deriveActivityId(sim.branchId, activityEnvelope.id);
  const activities = await readDurableActivities(sim.branchId);
  const started = activities.activities.find((activity) => activity.id === activityId);
  const target = started?.expectedCompleteAt ?? activities.storySecond;
  const drain = await drainBranchTo(sim.branchId, target);
  // A5: a short activity drain is honest, never a 500 — the activity started and its
  // completion trigger is durable, so it settles on a later beat if the drain stops short.
  const activityFallbacks = new CompositionFallbackCollector(chatId);
  noteDrainDiagnostics(activityFallbacks, "do_activity", drain);
  // The settled activity leaves a durable "You rest a while." beat,
  // phrased generically from the action's display label (never a raw id).
  const [definitionRow] = await db()
    .select({ payload: simActionDefinitions.payload })
    .from(simActionDefinitions)
    .where(
      and(
        eq(simActionDefinitions.branchId, sim.branchId),
        eq(simActionDefinitions.actionDefinitionId, command.actionDefinitionId),
      ),
    )
    .limit(1);
  const definition = definitionRow
    ? parseOr(simulationActionDefinitionSchema.nullable(), definitionRow.payload, null, undefined, "sim_action_definitions.payload")
    : null;
  await writeWorldBeat({
    chatId,
    branchId: sim.branchId,
    kind: "rested",
    activityLabel: actionChipLabel(command.actionDefinitionId, definition?.label),
    fallbacks: activityFallbacks.codes(),
    dedupeId: beatDedupeId,
  });
  return httpOk({ status: "performed", toStorySecond: drain.reachedStorySecond, drainShort: !drain.converged });
}
