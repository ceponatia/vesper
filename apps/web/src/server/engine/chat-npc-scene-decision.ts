// Stable chat pipeline/test entrypoint. Follow chat-npc-scene/orchestration.ts
// for the settle boundary, trigger.ts/classifier.ts for the model leg, and
// admission.ts for the shared shadow/authority evidence and chronology gates.
export {
  NPC_SCENE_DECISION_SCHEMA_VERSION,
  NPC_SCENE_DECISION_DEGRADED,
  type NpcSceneClassifierResult,
  npcSceneDecisionTelemetry,
} from "./chat-npc-scene/classifier";
export {
  chatNpcSceneDecisionMode,
  emptyChatNpcSceneSettleReport,
  beginChatNpcSceneDecision,
  finishChatNpcSceneDecision,
} from "./chat-npc-scene/orchestration";
export type {
  ChatNpcSceneRosterMemberInput,
  BeginChatNpcSceneDecisionInput,
  ChatNpcSceneDecisionHandle,
  ChatNpcSceneSettleReport,
} from "./chat-npc-scene/handle";
export { npcSceneDecisionTriggered } from "./chat-npc-scene/trigger";
export {
  type NpcSceneFloorInput,
  type NpcSceneDecisionEvaluationInput,
  type NpcSceneDecisionEvaluation,
  type NpcSceneDecisionAdmission,
  type NpcSceneDecisionAdmissionInput,
  admitNpcSceneDecision,
  evaluateNpcSceneDecision,
} from "./chat-npc-scene/admission";
