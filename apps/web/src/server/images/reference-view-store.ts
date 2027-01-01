/**
 * Storage and read-time projection for the character reference-view set.
 * Keep callers on this facade; follow the named exports to the operation owner.
 * The store's writes share the character lock in `reference-view-store/lock.ts`.
 *
 * Stored status is only what the last writer recorded. The sheet compares it
 * with the currently accepted portrait, assets, and render lineage at read time
 * rather than rewriting history; the state rule lives in the reference-view
 * contract. A character not owned by the caller reads as an empty set.
 */

export {
  type ReferenceViewExecutor,
  withReferenceViewLock,
} from "./reference-view-store/lock";
export {
  type ReferenceViewLease,
  type ReferenceViewLeaseClaim,
  referenceViewSlotBusy,
  referenceViewBuildLive,
  referenceViewReplacementBusy,
} from "./reference-view-store/leases";
export {
  REFERENCE_VIEW_LEASE_EXPIRED,
  reconcileExpiredReferenceViewWork,
  REFERENCE_VIEW_LOST_FILE_ERROR,
  failLostReferenceViewAsset,
  reconcileLostReferenceViewFiles,
  reconcileOrphanedReferenceViewAttempts,
} from "./reference-view-store/reconciliation";
export {
  REFERENCE_VIEW_UNKNOWN,
  type ReferenceViewRow,
  plannedReferenceViewsForCharacter,
  type AcceptedPortraitSource,
  readAcceptedPortraitSource,
  currentReferenceViewRows,
  currentReferenceViewRow,
  getReferenceViewSet,
  withLockedReferenceViewSet,
  getReferenceViewSummary,
  referenceViewsToRebuild,
} from "./reference-view-store/sheet";
export {
  REFERENCE_VIEW_UPSTREAM_UNAPPROVED,
  claimReferenceViewLeases,
  type ReserveReferenceViewInput,
  reserveReferenceView,
  reserveReferenceViewForBuild,
  type FinalizeReferenceViewInput,
  type InstallUploadedReferenceViewInput,
  type InstallUploadedReferenceViewResult,
  installUploadedReferenceView,
  type FinalizeReferenceViewResult,
  finalizeReferenceView,
  failReferenceView,
} from "./reference-view-store/build-attempts";
export {
  REFERENCE_VIEW_RETENTION_MS,
  referenceViewHistoryEntries,
  retiredReferenceViewAssets,
  clearReferenceViewAssetPointers,
} from "./reference-view-store/history";
export {
  type ReferenceViewReviewVerdict,
  type ReferenceViewWriteRefusal,
  type ReviewReferenceViewResult,
  reviewReferenceView,
  type RestoreReferenceViewResult,
  restoreReferenceView,
} from "./reference-view-store/review";
export {
  type RecoverReferenceViewResult,
  type ReferenceViewRecoveryRead,
  readReferenceViewRecovery,
  type ReferenceViewRecoveryClaim,
  claimReferenceViewRecovery,
  beatReferenceViewRecoveryClaim,
  type ReferenceViewRecoveryClaimSettlement,
  releaseReferenceViewRecoveryClaim,
  type InstallRecoveredReferenceViewInput,
  installRecoveredReferenceView,
} from "./reference-view-store/recovery";
