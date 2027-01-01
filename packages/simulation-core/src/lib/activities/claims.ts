import {
  claimHoldingActivityPhases,
  type ActivityClaim,
  type ActivityInstance,
} from "../../contracts/activities";

/** Claims an actor currently holds: the claims of every claim-holding activity they are in. */
export function heldClaimsForActor(
  activities: readonly ActivityInstance[],
  actorId: string,
): ActivityClaim[] {
  return activities
    .filter(
      (activity) =>
        claimHoldingActivityPhases.includes(activity.phase) && activity.actorIds.includes(actorId as never),
    )
    .flatMap((activity) => activity.claims);
}

/** Does the actor hold a body claim — the E3.2 rule that blocks departure. */
export function actorHoldsBodyClaim(activities: readonly ActivityInstance[], actorId: string): boolean {
  return heldClaimsForActor(activities, actorId).some((claim) => claim.kind === "body");
}
