export * from "./constants";
export * from "./jobs";
export * from "./keyed-lock";
export * from "./character-chat";
export * from "./simulation";
export { runProvisioning as provisionSuccessorChat } from "./simulation/successor-chats/provisioning";
export { listSuccessorChats } from "./simulation/successor-chats/listing";
export * from "./chat-pipeline";
export { previewChatAffordances, previewChatPhysicalGuidance, previewChatPrompt, previewChatVisualState } from "./chat-prompt-preview";
export type { ChatPromptPreview } from "./chat-prompt-preview";
export { chatVisualStateShadowInput } from "./chat-visual-state-cut";
export type { ChatVisualStateCut } from "./chat-visual-state-cut";
export { reextractExchangeMemory } from "./chat-message-edits";
export { repairChatContinuityAfterEdit } from "./chat-continuity-repair";
export type {
  ChatContinuityMemoryOutcome,
  ChatContinuityRepair,
  ChatContinuityRepairInput,
  ChatContinuitySummaryOutcome,
  ChatContinuityVoiceOutcome,
} from "./chat-continuity-repair";
export { deleteChat } from "./chat-delete";
export { stopChatReply } from "./chat-reply-stream";
export {
  buildNarratorRunProvenance,
  emptyReplyTakes,
  persistAssistantReply,
  pushReplyTake,
  replyTakesSchema,
  switchReplyTake,
  type ReplyTakes,
} from "./chat-reply-store";
export * from "./chat-reference-enqueue";
export * from "./chat-reference-images";
export * from "./chat-action-beat";
export * from "./chat-authority";
export * from "./engine-comparison";
export * from "./sim-beats";
export * from "./composition-diagnostics";
export * from "./chat-exchange-trace";
export * from "./sim-time-jobs";
export { runSimChatExchange } from "./sim-exchange";
export type { SimChatExchangeMode, SimChatExchangeResult } from "./sim-exchange/types";
export { isSimRoutedAuthority } from "./sim-exchange/context";
export { findStandingEngagement, findOrOpenStandingEngagement } from "./sim-exchange/engagements";
export { readSimChatClock, drainShortCode, noteDrainDiagnostics, drainBranchTo, moveArrivalTarget, settleStrandedInTransit } from "./sim-exchange/time";
export type { DrainShortReason, DrainResult } from "./sim-exchange/time";
export { runAccompanyTogether } from "./sim-exchange/travel";
export type { AccompanyResult } from "./sim-exchange/travel";
export { resolveCommand as resolveWorldPlayerCommand } from "./sim-exchange/player-commands/dispatch";
export type { CommandContext as WorldPlayerCommandContext } from "./sim-exchange/player-commands/context";
export {
  httpError as worldPlayerCommandHttpError,
  type CommandHttpResult as WorldPlayerCommandHttpResult,
} from "./sim-exchange/player-commands/responses";
export * from "./sim-narrator";
export * from "./sim-shadow";
export * from "./sim-surfaces";
export * from "./sim-visual-state";
export * from "./chat-callback";
export * from "./chat-feeling";
export * from "./chat-initiative";
export * from "./chat-intent";
export * from "./chat-relationships";
export * from "./chat-selfie";
// The inspector route validates the stored voice-exemplar shape; the append
// and remove mutators stay pipeline-internal.
export { voiceExemplarsSchema } from "./chat-voice";
export type { VoiceExemplar } from "./chat-voice";
export * from "./chat-vision";
export * from "./chat-summary";
export { loadLegacyChatRoster } from "./chat-legacy-participants";
export * from "./chat-affordances";
export * from "./chat-garment-affordances";
export * from "./chat-affordance-preview";
export * from "./chat-physical-guidance";
export * from "./chat-physical-guidance-render";
export * from "./chat-physical-guidance-preview";
export * from "./chat-recognition-adapter";
export * from "./chat-contact-events";
export { isActivityReply, readChatActivityView } from "./chat-activities/intimate-store";
export * from "./chat-permission-events";
// Two chat-contact identity values with callers outside the pipeline: the lane's
// player subject id (the permission override route,
// src/app/api/admin/chat-permissions) and the exchange event ref (the rollout
// trial's driver, which must reproduce an attempt id to bind a denial to it).
// The adapter itself stays out of the barrel — its DETECTOR surface is
// pipeline-internal, and neither of these is a detector.
export { chatContactEventRef, CHAT_CONTACT_PLAYER_SUBJECT } from "./chat-contact/identity";
export * from "./chat-npc-scene-envelope";
export * from "./visual-memory-store";
export * from "./chat-wardrobe";
export { hasOwnedWardrobeItems } from "./chat-wardrobe-items";
export * from "./chat-garments";
export * from "./chat-state";
export { runChatPulse } from "./chat-state/pulse-agent";
export type { ChatPulseInput } from "./chat-state/pulse-agent";
export { matchOutfitPresetInText, outfitChangeEvidenceValidated } from "./chat-state/outfit-evidence";
export type { OutfitEvidenceExchange, OutfitEvidenceOwner } from "./chat-state/outfit-evidence";
export { loadChatScenario, loadChatComposerModel, saveChatScenario, loadMilestonesSeenAt, loadChatState, saveChatState, persistChatState } from "./chat-state/store";
export { savePreExchangeScenario, rollbackScenario, loadPreExchangeScenario, savePreExchangeSnapshot, loadPreExchangeState } from "./chat-state/snapshots";
export { persistSurfaceTransferSettlement } from "./chat-state/surface-transfer";
export type { ChatSurfaceTransferInput } from "./chat-state/surface-transfer";
export { editChatState } from "./chat-state/edit";
export type { ChatStateEdit } from "./chat-state/edit";
export {
  editChatScenario,
  editInspectorState,
  editParticipantState,
  editParticipantWardrobe,
  editPlayerPersona,
  editPlayerWardrobe,
} from "./chat-state/focused-edit";
export type {
  InspectorStateEdit,
  ParticipantStateEdit,
  ParticipantWardrobeEdit,
  PlayerWardrobeEdit,
  ScenarioEdit,
} from "./chat-state/focused-edit";
export {
  inspectorStateView,
  participantStateView,
  participantWardrobeView,
  playerWardrobeView,
  scenarioView,
} from "./chat-state/focused-read";
export * from "./chat-memory";
export * from "./chat-scene-sketch";
export * from "./chat-meanwhile";
export * from "./prompts/chat-extractors";
export * from "./prompts/chat-meanwhile";
export * from "./prompts/chat-scene-sketch";
export * from "./prompts/chat-summary";
export * from "./prompts/chat-state";
export * from "./prompts/character-chat";
export * from "./prompts/sim-render";
// prompts/constants re-exports engine constants; only its unique values here.
export {
  AGENT_INPUT_CAP,
  AGENT_NARRATION_CAP,
  DEFAULT_NARRATION_SHAPE,
  type NarrationLane,
  NARRATION_LANE_DEFAULTS,
  NARRATION_SHAPE_IDS,
  NARRATION_SHAPE_PROFILES,
  type NarrationShapeId,
  chatContactActionsEnabled,
  chatGarmentCuesEnabled,
  chatPhysicalConstraintsEnabled,
  chatRomanticPermissionDevOverrideEnabled,
  chatRomanticPermissionEnabled,
  narrationShapeId,
  readDevNarrationShape,
  setDevNarrationShape,
} from "./prompts/constants";

export { findPlaytestFixture, listPlaytestFixtures } from "./chat-playtest-fixtures";
export { startPlaytest } from "./chat-playtests";

export { applyWorldCharacterImport, previewWorldCharacterImport } from "./world-character-import";
export { resolveWorldSeed, saveWorldSeed } from "./world-character-source";
export {
  loadWorldPrimary, loadWorldRoster, readWorldCharacterProfile, worldCardAvatar, worldCardName, worldChatCondition,
} from "./world-characters";
