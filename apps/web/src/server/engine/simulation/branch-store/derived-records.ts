import { replayKnowledgeHistory } from "@vesper/simulation-core/knowledge";
import { replayObservationsHistory } from "@vesper/simulation-core/perception";
import { replaySocialLedgerHistory } from "@vesper/simulation-core/social";
import { replaySoftCanonHistory } from "@vesper/simulation-core/soft-canon";
import { insertReplayedKnowledge } from "../knowledge-recorder";
import { insertReplayedObservations } from "../observation-store";
import { insertReplayedSocialLedger } from "../social-recorder";
import { insertReplayedSoftCanon } from "../soft-canon-recorder";
import type { SimTx } from "../trigger-projector";
import type { ForkReplayCut } from "./replay-input";
import type { SpaceProjection } from "@vesper/simulation-core/contracts/space";
import type { CommitmentsProjection } from "@vesper/simulation-core/contracts/commitments";

export async function materializeForkDerivedRecords(
  tx: SimTx,
  cut: ForkReplayCut,
  childSpaceSeed: SpaceProjection,
  childCommitments: CommitmentsProjection,
): Promise<void> {
  const { childBranchId, inherited } = cut;

  // E4.1 observations: pure derivations of the inherited stream — replayed
  // onto the same reverse-derived space seed the child's loci used, so the
  // child holds exactly the observation rows its visible history explains.
  const childObservations = replayObservationsHistory({
    spaceSeed: childSpaceSeed,
    events: inherited,
  });
  await insertReplayedObservations(tx, childObservations.observations, childBranchId);

  // E4.2 knowledge: fold the inherited disclosures through the pure kernel
  // against the observations just replayed — the child holds exactly the
  // assertion and belief rows its visible history explains.
  const childKnowledge = replayKnowledgeHistory({
    events: inherited,
    observations: childObservations.observations,
  });
  await insertReplayedKnowledge(tx, childKnowledge, childBranchId);

  // E5.5 relationship ledger: a derived-and-persisted projection with no
  // incremental state machine — a full rebuild re-derives from the
  // inherited stream alone, the SAME fold the incremental recorder calls.
  // `commitmentById` resolves from `childCommitments`, the commitments
  // projection already rebuilt in this fork — a pure
  // in-memory lookup, no extra query.
  const childCommitmentById = new Map<string, { kind: string; promisedToActorId?: string }>(
    childCommitments.commitments.map((commitment) => [
      commitment.id,
      { kind: commitment.kind, ...(commitment.promisedToActorId === undefined ? {} : { promisedToActorId: commitment.promisedToActorId }) },
    ]),
  );
  const childSocialLedger = replaySocialLedgerHistory({
    events: inherited,
    commitmentById: (commitmentId) => childCommitmentById.get(commitmentId),
  });
  await insertReplayedSocialLedger(tx, childSocialLedger, childBranchId);

  // E4.3 soft canon: every event carries its post-fold snapshot, so
  // the child's bounded store rebuilds from the inherited stream alone.
  // Persisted cuts are NOT copied — they are presentation artifacts; a
  // retaken scene re-prepares and mints its own.
  const childSoftCanon = replaySoftCanonHistory(inherited);
  await insertReplayedSoftCanon(tx, childSoftCanon, childBranchId);
}
