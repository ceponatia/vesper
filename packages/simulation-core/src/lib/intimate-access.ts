import { intimateActivities, type IntimateAction } from "../contracts/intimate";

/** Physical evidence for the named pair and action, supplied by the host. */
export type IntimateAccess = {
  /** The pair has stable physical support. */
  supported: boolean;
  /** The actor is close enough to smell the recipient's feet without contact. */
  withinReach: boolean;
  feetBare: boolean;
  /** An incompatible claim on either participant blocks the action. */
  conflict: boolean;
  /** A sanitized scent descriptor attested for the recipient's bare feet. */
  scent?: string;
};

export function canStartIntimateAction(action: IntimateAction, access?: IntimateAccess): boolean {
  return action === "action.sniff_feet" && intimateActivities[action].physicalSupport
    && access?.supported === true && access.withinReach === true
    && access.feetBare === true && access.conflict === false;
}

/** The host has already checked that the action is ongoing and this observer is its actor. */
export function observeIntimateAction(
  action: IntimateAction,
  access?: IntimateAccess,
): { scent: string } | undefined {
  if (!canStartIntimateAction(action, access)) return undefined;
  const scent = access?.scent;
  return typeof scent === "string" && scent.trim().length > 0 ? { scent } : undefined;
}
