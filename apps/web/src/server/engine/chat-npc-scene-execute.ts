// Stable pure execution/test entrypoint. The ordered scene walk lives in
// chat-npc-scene/execute.ts; trace.ts supplies both modes with payload vocabulary.
export {
  NPC_SCENE_DECISION_DETAIL_MAX,
  npcSceneQuoteHash,
  npcSceneCandidateSummary,
  npcSceneDropEvidence,
  npcSceneCandidateSlot,
  npcSceneFloorDetail,
  recordNpcSceneDrop,
} from "./chat-npc-scene/trace";
export {
  type NpcSceneExecutionFloor,
  type NpcSceneExecutionMember,
  type NpcSceneMaterialCut,
  type NpcSceneExecutionInput,
  type NpcSceneExecution,
  executeNpcSceneDecision,
} from "./chat-npc-scene/execute";
