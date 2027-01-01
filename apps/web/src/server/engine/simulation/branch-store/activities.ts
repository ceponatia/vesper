import { eq } from "drizzle-orm";
import {
  isActivityEvent,
  isCommitmentEvent,
  isEngagementEvent,
} from "@vesper/simulation-core/contracts/branching";
import { emptyActivitiesSeed, replayActivitiesHistory } from "@vesper/simulation-core/activities";
import { emptyCommitmentsSeed, replayCommitmentsHistory } from "@vesper/simulation-core/commitments";
import { emptyEngagementsSeed, replayEngagementsHistory } from "@vesper/simulation-core/engagements";
import {
  simActionDefinitions,
  simActivities,
  simCommitments,
  simEngagements,
  simTemporalPressures,
} from "@/server/db";
import { activityRowInsert } from "../activity-store";
import { commitmentRowInsert, pressureRowInsert } from "../commitment-store";
import { engagementRowInsert } from "../engagement-store";
import type { SimTx } from "../trigger-projector";
import type { ForkReplayCut } from "./replay-input";
import type { CommitmentsProjection } from "@vesper/simulation-core/contracts/commitments";

export async function materializeForkActivities(
  tx: SimTx,
  cut: ForkReplayCut,
  parentBranchId: string,
): Promise<CommitmentsProjection> {
  const { childBranchId, inherited, rootOriginStorySecond } = cut;

  // E3.2 activities: the action catalog copies over as authored statics;
  // activity instances are fully evented and replay from the empty seed. A
  // fork mid-activity keeps the child's claims held with the completion
  // trigger re-armed by the ledger above; a cancelled activity's trigger is
  // recognized retired.
  const parentDefinitionRows = await tx
    .select()
    .from(simActionDefinitions)
    .where(eq(simActionDefinitions.branchId, parentBranchId));
  if (parentDefinitionRows.length > 0) {
    await tx.insert(simActionDefinitions).values(
      parentDefinitionRows.map((row) => ({
        branchId: childBranchId,
        actionDefinitionId: row.actionDefinitionId,
        version: row.version,
        payload: row.payload,
      })),
    );
  }
  const childActivities = replayActivitiesHistory({
    seed: emptyActivitiesSeed(childBranchId, rootOriginStorySecond),
    events: inherited,
  });
  const activitySequenceById = new Map<string, number>();
  for (const event of inherited) {
    if (isActivityEvent(event)) activitySequenceById.set(event.payload.activityInstanceId, event.sequence);
  }
  if (childActivities.activities.length > 0) {
    await tx.insert(simActivities).values(
      childActivities.activities.map((activity) =>
        activityRowInsert(childBranchId, activity, activitySequenceById.get(activity.id) ?? 0),
      ),
    );
  }

  // E3.3 commitments: fully evented like activities — replay from the empty
  // seed; notice/deadline triggers re-arm or complete through the ledger.
  const childCommitments = replayCommitmentsHistory({
    seed: emptyCommitmentsSeed(childBranchId, rootOriginStorySecond),
    events: inherited,
  });
  const commitmentSequenceById = new Map<string, number>();
  // `pressure_acknowledged` (E5.5 slice 3) carries no `commitmentId` — it is
  // deliberately absent from `commitmentEventTypeList` (its payload shape is
  // structurally incompatible) — so a pressure row's "last touch" can't be
  // read off `commitmentSequenceById` alone: a pressure most recently
  // touched by an acknowledgment would otherwise be under-stamped with its
  // source commitment's older sequence. Track acknowledgments separately,
  // keyed by pressure id (mirrors the engagement-side fix a few lines below
  // — `engagementEventTypeList` gained `pressure_acknowledged` because its
  // payload DOES carry `engagementId`), and take the max of the two when
  // stamping `updatedSequence`.
  const pressureAcknowledgedSequenceById = new Map<string, number>();
  for (const event of inherited) {
    if (isCommitmentEvent(event)) commitmentSequenceById.set(event.payload.commitmentId, event.sequence);
    if (event.type === "pressure_acknowledged") {
      pressureAcknowledgedSequenceById.set(event.payload.pressureId, event.sequence);
    }
  }
  if (childCommitments.commitments.length > 0) {
    await tx.insert(simCommitments).values(
      childCommitments.commitments.map((commitment) =>
        commitmentRowInsert(childBranchId, commitment, commitmentSequenceById.get(commitment.id) ?? 0),
      ),
    );
  }
  if (childCommitments.pressures.length > 0) {
    await tx.insert(simTemporalPressures).values(
      childCommitments.pressures.map((pressure) =>
        pressureRowInsert(
          childBranchId,
          pressure,
          Math.max(
            commitmentSequenceById.get(pressure.sourceCommitmentId) ?? 0,
            pressureAcknowledgedSequenceById.get(pressure.id) ?? 0,
          ),
        ),
      ),
    );
  }

  // E3.4 engagements: fully evented — replay from the empty seed.
  const childEngagements = replayEngagementsHistory({
    seed: emptyEngagementsSeed(childBranchId, rootOriginStorySecond),
    events: inherited,
  });
  const engagementSequenceById = new Map<string, number>();
  for (const event of inherited) {
    if (isEngagementEvent(event)) engagementSequenceById.set(event.payload.engagementId, event.sequence);
  }
  if (childEngagements.engagements.length > 0) {
    await tx.insert(simEngagements).values(
      childEngagements.engagements.map((engagement) =>
        engagementRowInsert(childBranchId, engagement, engagementSequenceById.get(engagement.id) ?? 0),
      ),
    );
  }

  return childCommitments;
}
