// The folder's front door and sole lifecycle callback installation owner.
// Deletion and scheduled maintenance consume the live slots in
// asset-lifecycle-hooks.ts; neither imports a derived-asset service. Installers
// run during this barrel's initialization, before external callers can delete
// or sweep. Leaves import their owning siblings and never this aggregate.
import { installIdentityPackMaintenance } from "./identity-pack-maintenance";
import { installReferenceViewMaintenance } from "./reference-view-maintenance";

installIdentityPackMaintenance();
installReferenceViewMaintenance();

// Services split across modules import each other directly and may expose
// helpers no caller outside this folder may use. Those services are re-exported
// by NAME rather than with `export *`: the folder's public surface stays exactly
// what it was before the split, and a cross-module helper cannot reach a route by
// accident (nor silently vanish from this barrel when a second module happens to
// export the same name — an ambiguous `export *` name is dropped, not reported).
// Modules absent below export nothing public: the pack service's derivation and
// promotion halves, the lab's five lanes and the staged bench's subject cut.

export { absoluteImagePath, dataRoot, imageRelativePath, storedImageFormat } from "./paths";
export { CHARACTER_MEDIA_JOB_LIMIT, listCharacterMediaJobs } from "./character-media-jobs";
export {
  type ImageRow,
  type ImageKind,
  type ImageEntityKind,
  type ImageFileRef,
  readImageBytes,
  type CreateImageAssetOptions,
  createImageAsset,
  type WrittenImageInfo,
  WEBP_QUALITY,
  SHARP_DECODE_LIMITS,
  writeWebpAtomic,
  imageMeta,
  saveImageBuffer,
  GALLERY_IMAGE_KINDS,
  PORTRAIT_IMAGE_KINDS,
  HIDDEN_IMAGE_KINDS,
  imageStorageQuotaCondition,
  storageQuotaBytes,
  CHAT_PRIVATE_IMAGE_KINDS,
  UNSHAREABLE_IMAGE_KINDS,
  isShareableImageKind,
  failImage,
} from "./asset-storage";
export {
  type ImageProduceResult,
  type ImagePipelineStatus,
  type ImagePipelineOutcome,
  type ImagePipelineThrown,
  type ImagePipelineOptions,
  type ImagePipelineResult,
  runImagePipeline,
} from "./assets";
export {
  purgeImagesWhere,
  deleteOwnedImage,
  deleteNonGalleryCharacterImages,
  clearEntityImagePointers,
  deleteOwnedImages,
} from "./asset-deletion";
export {
  type IdentityPackMaintenanceHooks,
  registerIdentityPackMaintenance,
  type ReferenceViewMaintenanceHooks,
  registerReferenceViewMaintenance,
} from "./asset-lifecycle-hooks";
export {
  deleteChatUploads,
  deleteChatAssets,
  claimChatAttachments,
  chatAttachmentPaths,
} from "./asset-chat-files";
export { cloneEntityImages } from "./asset-clone";
export {
  type SweepResult,
  type SweepOptions,
  type FailedImageCandidate,
  type FailedImageRetirementPlan,
  planFailedImageRetirement,
  sweepOrphans,
  kickImageSweep,
} from "./asset-maintenance";

export {
  identityPackLockKey,
  type IdentityPackPolicyProjection,
  type IdentityPackRow,
  isRetryableIdentityPackFailure,
  type JsonColumn,
  packRowToContract,
  projectIdentityPackPolicy,
  readJsonColumn,
  setIdentityIntrinsicPolicyForTesting,
  sourceContentHashOf,
} from "./identity-pack-store";
export {
  deriveIdentityPackWithoutProcessLockForTesting,
  ensureIdentityPack,
  RESERVATION_JOIN_MS,
} from "./identity-pack-ensure";
export {
  getIdentityPackForOwner,
  getIdentityPackHistoryForAdmin,
  getIdentityPackRevisionForTrial,
  type IdentityPackHistory,
  type IdentityPackRevisionForTrialCode,
  type IdentityPackRevisionForTrialInput,
  type IdentityPackRevisionForTrialResult,
  type IdentityPackSummary,
  identityPackSummaryToWire,
} from "./identity-pack-read";
export {
  type ManualIdentityCropConflict,
  type ManualIdentityCropInput,
  type ManualIdentityCropRejection,
  type ResetIdentityPackInput,
  resetIdentityPackToAutomatic,
  saveManualIdentityCrop,
  type SaveManualIdentityCropInput,
  type SaveManualIdentityCropResult,
} from "./identity-pack-manual";
export {
  IDENTITY_PACK_TRIAL_CORPORA,
  type IdentityPackBatchCounts,
  type IdentityPackBatchOutcome,
  MAX_IDENTITY_PACK_PREPARATION_PASSES,
  prepareIdentityPacksBatch,
  type PrepareIdentityPacksBatchInput,
  type PrepareIdentityPacksBatchResult,
  queueIdentityPackPreparation,
  runIdentityPackPreparationForTesting,
} from "./identity-pack-preparation";
export {
  type CleanupIdentityPackOptions,
  cleanupIdentityPackRevisions,
  deleteCharacterIdentityAssets,
  findIdentityPackInconsistencies,
  IDENTITY_PACK_REVISION_RETENTION_MS,
  type IdentityPackCleanupResult,
  type IdentityPackSweepFindings,
  invalidateIdentityPackForSource,
  type InvalidateIdentityPackInput,
} from "./identity-pack-maintenance";
export * from "./identity-pack-references";
export * from "./identity-pack-consume";
export * from "./portrait-acceptance";
export {
  clearReferenceViewAssetPointers,
  claimReferenceViewLeases,
  currentReferenceViewRow,
  currentReferenceViewRows,
  failReferenceView,
  finalizeReferenceView,
  getReferenceViewSet,
  getReferenceViewSummary,
  plannedReferenceViewsForCharacter,
  readAcceptedPortraitSource,
  reconcileExpiredReferenceViewWork,
  reconcileOrphanedReferenceViewAttempts,
  referenceViewSlotBusy,
  REFERENCE_VIEW_LEASE_EXPIRED,
  REFERENCE_VIEW_UNKNOWN,
  referenceViewHistory,
  referenceViewHistoryEntries,
  referenceViewsToRebuild,
  reserveReferenceView,
  retiredReferenceViewAssets,
  reviewReferenceView,
  restoreReferenceView,
  withReferenceViewLock,
  type AcceptedPortraitSource,
  type RecoverReferenceViewResult,
  type ReferenceViewReviewVerdict,
  type ReferenceViewLease,
  type ReferenceViewLeaseClaim,
  type ReferenceViewRow,
  type ReferenceViewWriteRefusal,
  type ReviewReferenceViewResult,
} from "./reference-view-store";
export {
  recoverReferenceView,
  REFERENCE_VIEW_OUTPUT_EXPIRED,
  REFERENCE_VIEW_OUTPUT_RECOVERED,
  REFERENCE_VIEW_OUTPUT_UNAVAILABLE,
} from "./reference-view-recovery";
export {
  IMAGE_OUTPUT_EXPIRED,
  IMAGE_OUTPUT_RECOVERED,
  IMAGE_OUTPUT_UNAVAILABLE,
  imageOutputRecoverable,
  RECOVERABLE_IMAGE_KINDS,
  recoverImageOutput,
  type ImageOutputRecoveryRefusal,
  type RecoverImageOutputInput,
  type RecoverImageOutputResult,
} from "./image-output-recovery";
export {
  loadConsumableReferenceView,
  REFERENCE_VIEW_DROPPED_FOR_CAPACITY,
  REFERENCE_VIEW_UNAVAILABLE,
  type LoadConsumableReferenceViewInput,
  type LoadConsumableReferenceViewResult,
  type ReferenceViewUnavailableReason,
} from "./reference-view-consume";
export {
  buildReferenceViews,
  REFERENCE_VIEW_BODY_REFERENCE_DROPPED,
  REFERENCE_VIEW_BUILD_FAILED,
  referenceViewBodyRoutes,
  referenceViewInstruction,
  type BuildReferenceViewsInput,
  type ReferenceViewBuildReport,
} from "./reference-view-build";
export {
  BODY_REFERENCE_UNKNOWN,
  BODY_REFERENCE_UNREADABLE,
  getBodyReferenceSet,
} from "./body-reference-store";
export {
  removeBodyReference,
  retagBodyReference,
  type BodyReferenceWriteRefusal,
  type BodyReferenceWriteResult,
} from "./body-reference-writes";
export {
  uploadBodyReference,
  type UploadBodyReferenceInput,
  type UploadBodyReferenceResult,
} from "./body-reference-upload";
export {
  uploadReferenceView,
  type UploadReferenceViewInput,
  type UploadReferenceViewResult,
} from "./reference-view-upload";
export { REFERENCE_VIEW_RETENTION_MS, referenceViewRetentionDays, referenceViewSweepPass } from "./reference-view-maintenance";
export {
  deleteIdentityPackTrialRun,
  type DeleteIdentityPackTrialRunResult,
  type ExecutedTrialCell,
  getIdentityPackTrialRunDetail,
  type IdentityPackTrialCellRow,
  type IdentityPackTrialCellView,
  identityPackTrialLockKey,
  type IdentityPackTrialRefusal,
  type IdentityPackTrialRunDetail,
  type IdentityPackTrialRunRow,
  listIdentityPackTrialRuns,
  readTrialVerdicts,
  trialPairLeftIsA,
} from "./identity-pack-trial-store";
export {
  createIdentityPackTrialRun,
  type CreateIdentityPackTrialRunInput,
  type CreateIdentityPackTrialRunResult,
} from "./identity-pack-trial-plan";
export {
  executeIdentityPackTrialCells,
  type ExecuteIdentityPackTrialCellsInput,
  type ExecuteIdentityPackTrialCellsResult,
  runTrialExecutionPassForTesting,
  STALE_CLAIM_MS,
} from "./identity-pack-trial-execute";
export {
  setTrialRendererForTesting,
  type TrialCellRenderer,
  type TrialCellRenderInput,
} from "./identity-pack-trial-render";
export {
  identityPackTrialSummary,
  nextUnreviewedTrialPair,
  type NextUnreviewedTrialPairResult,
  recordTrialVerdict,
  type RecordTrialVerdictInput,
  type RecordTrialVerdictResult,
  submitTrialPairGrade,
  type SubmitTrialPairGradeInput,
  type SubmitTrialPairGradeResult,
} from "./identity-pack-trial-review";
export * from "./identity-trial-model-versions";
export {
  deleteImageLabExperiment,
  type DeleteImageLabExperimentResult,
  getImageLabExperimentDetail,
  type ImageLabExperimentRow,
  type ImageLabProviderOutcome,
  type ImageLabRefusal,
  type ImageLabRunPayload,
  listImageLabExperiments,
  recordImageLabVerdict,
  type RecordImageLabVerdictResult,
} from "./image-lab-store";
export { type ImageLabRenderer, type ImageLabRenderRequest, setImageLabRendererForTesting } from "./image-lab-render";
export {
  isOwnedImageSourceKind,
  type ListOwnedImageSourcesOptions,
  listOwnedImageSources,
  OWNED_IMAGE_SOURCE_DEFAULT_LIMIT,
  OWNED_IMAGE_SOURCE_KINDS,
  OWNED_IMAGE_SOURCE_MAX_LIMIT,
  type OwnedImageSource,
  ownedImageRow,
  readOrderedInputBytes,
  readOwnedImageBytes,
} from "./owned-image-reads";
export {
  createImageGeneratorRun,
  type CreateImageGeneratorRunInput,
  type CreateImageGeneratorRunResult,
  deleteImageGeneratorRun,
  type DeleteImageGeneratorRunResult,
  deleteImageGeneratorRuns,
  type DeleteImageGeneratorRunsResult,
  deleteImageGeneratorUpload,
  type DeleteImageGeneratorUploadResult,
  deleteImageGeneratorUploads,
  type DeleteImageGeneratorUploadsResult,
  getImageGeneratorRunDetail,
  imageGeneratorOutputOffer,
  imageGeneratorOutputRecoverable,
  type ImageGeneratorProviderOutcome,
  type ImageGeneratorRunPayload,
  type ImageGeneratorRunRow,
  imageGeneratorRunSettled,
  listImageGeneratorRuns,
  listImageGeneratorUploads,
  toWireImageGeneratorRun,
} from "./image-generator-store";
export { discardFailedWiroGeneratorRun, retryWiroGeneratorCleanup } from "./image-generator-wiro-cleanup";
export { createImageGeneratorLayerizeRun } from "./image-generator-layerize";
export { runImageGeneratorRun } from "./image-generator-run";
export {
  type ImageGeneratorRecoveryResult,
  IMAGE_GENERATOR_OUTPUT_EXPIRED,
  IMAGE_GENERATOR_OUTPUT_RECOVERED,
  IMAGE_GENERATOR_OUTPUT_UNAVAILABLE,
  recoverImageGeneratorOutput,
  type RecoverImageGeneratorOutputInput,
} from "./image-generator-recovery";
export {
  type GeneratorRenderer,
  type GeneratorRenderRequest,
  setImageGeneratorRendererForTesting,
} from "./image-generator-render";
// Issue #246 — the flagged owner-admin face-repair action, over the Generator
// run path above. `face-repair-flag.ts` is the env gate; `face-repair.ts` is
// the pure decision logic plus the owner-scoped loads the route composes.
export { imageFaceRepairEnabled } from "./face-repair-flag";
export * from "./face-repair";
export {
  createImageLabExperiment,
  type CreateImageLabExperimentInput,
  type CreateImageLabExperimentResult,
} from "./image-lab-create";
export { runImageLabExperiment } from "./image-lab-run";
export {
  claimImageLabCivitaiRecovery, recoverImageLabCivitaiOutput, releaseImageLabCivitaiRecovery,
} from "./image-lab-civitai-recovery";
export { claimImageLabWiroRecovery, recoverImageLabWiroOutput, releaseImageLabWiroRecovery } from "./image-lab-wiro-recovery";
export * from "./image-lab-controls";
export * from "./image-loras";
export * from "./identity-lora-bindings";
export * from "./models";
export * from "./model-profiles";
export { readImageWorkflowDefaults, writeImageWorkflowDefault, resolveReferenceViewDefault } from "./image-workflow-defaults";
export { describeCatalogModel, loadImageCatalog, profileWorkflowProblem, selectCatalogProfile } from "./image-model-catalog";
export * from "./model-versions";
export * from "./render-intent";
export * from "./render-fingerprint";
export * from "./route-safe";
export * from "./chat-look";
export { lookCharactersWithRetryableReference } from "./chat-reference-tracking";
export * from "./monogram";
export { type AvatarStyle, type AvatarWardrobeItem, toWornInputs, wardrobeGarmentKey } from "./avatar-wardrobe";
export {
  buildSceneComposerPrompt,
  emptySceneSpec,
  formatExposure,
  RECENT_NARRATION_LATEST_CHARS,
  RECENT_NARRATION_PRIOR_CHARS,
  RECENT_NARRATION_TURNS,
  RECENT_PLAYER_MESSAGE_CHARS,
  SCENE_COMPOSER_SYSTEM,
  sceneEvidenceCorpus,
  type SceneComposerContext,
  sceneComposerSystem,
  type ScenePresentCharacter,
  type SceneSpec,
  sceneSpecSchema,
  type SceneWornItem,
  wardrobeOutfitSummary,
} from "./prompts-scene-composer";
export {
  bindLimbsToOwner,
  emptySceneRenderPlan,
  heuristicFocalName,
  mentionsLimb,
  normalizeName,
  resolveScenePlan,
  type SceneCharacterSpec,
  type SceneRenderPlan,
  scrubBlush,
  scrubPlayerFromAction,
  viewerGazeToCamera,
} from "./prompts-scene-plan";
export { applySceneCastVisual, type SceneSubjectVisualSlice } from "./scene-subject-visual";
export {
  buildEntityPromptProgram,
  isEntityPromptRefusal,
  type EntityPromptProgram,
  type EntityPromptProgramInput,
  type EntityPromptProgramResult,
} from "./entity-prompt-program";
// The character-lane pack seeds register their packs and bindings at import
// time, exactly like the package's own 2512 seed. Exporting them here makes the
// registration a visible import edge of the folder rather than a side effect of
// whichever module loads first; it changes no production render — only the
// entity lane resolves bindings today, and it asks for item/location alone.
export * from "./packs-qwen-2511";
export * from "./packs-qwen-2512-portrait";
// The one semantic path a character lane's prompt program is built on — the
// only prompt path a character lane has.
export {
  buildCharacterPromptProgram,
  characterPromptUnboundRefusal,
  isCharacterPromptCompiled,
  isCharacterPromptRefusal,
  isCharacterPromptUnbound,
  variantChangeOperation,
  IMAGE_CHARACTER_PROMPT_PACK_MISSING,
  VARIANT_CHANGE_CONCEPTS,
  type CharacterPromptLane,
  type CharacterPromptProgram,
  type CharacterPromptProgramInput,
  type CharacterPromptProgramRefusal,
  type CharacterPromptProgramResult,
  type CharacterPromptProgramUnbound,
  type CharacterPromptSubjectCut,
  type CharacterPromptTask,
} from "./character-prompt-program";
export * from "./avatar";
export * from "./avatar-replay";
export {
  buildStandaloneLaneCut,
  buildStandaloneSubjectCut,
  portraitPerception,
  standaloneSubjectPromptCut,
  type StandaloneLaneCutInput,
  type StandaloneLaneViewpoint,
  type StandaloneSubjectCut,
  type StandaloneSubjectCutInput,
} from "./standalone-subject-visual";
export * from "./variants";
export * from "./upload";
export {
  resolveScenePose,
  scenePoseFrontViewRejection,
  scenePoseProfileRejection,
  type ResolvedScenePose,
} from "./scene-pose-eligibility";
export { listScenePoseUploads } from "./scene-pose-upload";
export * from "./entity";
export { readItemReferenceImageId, removeItemReference, uploadItemReference } from "./item-reference";
export * from "./scene";
export * from "./character-scene";
export * from "./scene-references";
export {
  mergeRenderAdvisoryReview,
  type RenderAdvisoryReviewOutcome,
  type RenderAdvisoryReviewRequest,
} from "./render-advisories-review";
export { inspectImageRegistration, saveImageRegistration } from "./image-model-registration";
