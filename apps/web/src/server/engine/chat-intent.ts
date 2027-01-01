/**
 * Stable entry point for Character Chat's one-turn intent reads. These reads are
 * deterministic, add no model call, and do not persist a hint in chat history.
 *
 * Player cues and the sensory allowance live in cue.ts, targeted sensory reads
 * in sensory-focus.ts, movement in scene-movement.ts and its actor/destination
 * helpers, and reply cadence and attribution in reply-discipline.ts.
 */
export {
  deriveChatSensoryAllowance,
  detectChatCue,
  type ChatCueDetectionContext,
  type ChatCueHint,
  type ChatSensoryAllowance,
} from "./chat-intent/cue";
export { type SceneMovementPlace } from "./chat-intent/movement-destination";
export {
  detectSceneMovement,
  detectWithinPlaceMovement,
  readSceneMovement,
  SCENE_MOVEMENT_MAX_INPUT_CHARS,
  type SceneMovementContext,
  type SceneMovementRead,
} from "./chat-intent/scene-movement";
export {
  detectSensoryFocus,
  type SensoryFocusCharacter,
  type SensoryFocusDetectionContext,
  type SensoryFocusHint,
  type SensoryFocusSense,
} from "./chat-intent/sensory-focus";
export {
  buildChatReplyGates,
  isCheckInReply,
  mentionsCharacter,
  replyEndsInQuestion,
  spokeInReply,
} from "./chat-intent/reply-discipline";
