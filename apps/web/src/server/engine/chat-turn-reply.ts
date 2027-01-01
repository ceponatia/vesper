import { and, eq } from "drizzle-orm";
import { mergeChatMessageMeta, serializeChatMessageMeta, type ChatMessageMeta } from "@/contracts/turns/chat-message-meta";
import { characterChatMessages } from "../db";
import { writeActivityReply, type PreparedActivity } from "./chat-activities/activity-store";
import { expireActivity } from "./chat-activities/intimate";
import { currentReplyTakes, persistAssistantReply, pushReplyTake } from "./chat-reply-store";
import type { ChatRetakeTarget } from "./chat-turn-admission";

/**
 * Write this take with the same activity evidence transaction and prompt/reply
 * guards as the ordinary reply store. A refusal never starts post-turn work.
 */
export async function persistChatTurnReply(args: {
  chatId: string;
  characterId: string;
  assistantMessageId: string;
  promptMessageId: string | null;
  regenerateTarget: ChatRetakeTarget | null;
  activity: PreparedActivity;
  full: string;
  complete: boolean;
  traceId: string;
  replyMeta: ChatMessageMeta;
  now: Date;
}): Promise<"activity_evidence_changed" | "row_deleted_mid_stream" | null> {
  const {
    chatId, characterId, assistantMessageId, promptMessageId, regenerateTarget,
    activity, full, complete, traceId, replyMeta, now,
  } = args;
  const rendered = { text: full, trace: traceId, complete };
  let persisted: boolean;
  if (regenerateTarget?.meta.contextual && !activity.contextual) {
    return "activity_evidence_changed";
  }
  if (regenerateTarget) {
    // Update the row in place: the old take stays browsable, the new one is
    // active. Row-existence is the guard — a delete landing
    // mid-stream makes this a no-op.
    const takes = await currentReplyTakes(chatId, regenerateTarget.id);
    if (takes === null) {
      // row deleted mid-stream: the reply never actually persisted, so
      // this is a genuine failure, not a deliberate skip — the derived
      // outcome must not read back "ok" over an unpersisted reply.
      return "row_deleted_mid_stream";
    }
    const next = pushReplyTake(takes, regenerateTarget.content, full, now.toISOString(), {
      // The take being displaced keeps the run that wrote it; a row from before
      // provenance existed has none, and that take is simply unlabelled.
      ...(regenerateTarget.meta.narratorRun === undefined ? {} : { current: regenerateTarget.meta.narratorRun }),
      fresh: replyMeta.narratorRun,
    });
    const target = regenerateTarget;
    persisted = await writeActivityReply(activity, { ...rendered, take: next.activeId }, async (client, guarded, contextual) => {
      await client
        .update(characterChatMessages)
        .set({
          content: full,
          takes: next,
          // Re-derive this lane's keys while preserving unreadable and unknown
          // metadata from other writers or newer deployments.
          meta: serializeChatMessageMeta(
            mergeChatMessageMeta(target.meta, {
              ...(activity.contextual ? { contextual } : {}),
              ...(activity.plan ? { intimate: guarded } : replyMeta.intimate ? { intimate: replyMeta.intimate }
                : target.meta.intimate && !complete ? { intimate: expireActivity(target.meta.intimate) } : {}),
              actionBeat: replyMeta.actionBeat,
              narratorRun: replyMeta.narratorRun,
              stopped: replyMeta.stopped,
              // #637: a regenerate re-derives the trace key too — omitting
              // it would leave the REPLACED take's traceId on the row,
              // naming an exchange that no longer wrote what's displayed.
              traceId: replyMeta.traceId,
              // Row-TYPE markers this render contradicts: the legacy lane wrote the
              // prose now on the row, so it is neither a successor turn nor a world
              // beat, and leaving either marker would render a normal reply as a
              // muted system line.
              worldBeat: undefined,
              simTurn: undefined,
            }),
          ),
        })
        .where(and(eq(characterChatMessages.id, target.id), eq(characterChatMessages.chatId, chatId)));
    });
  } else {
    persisted = await writeActivityReply(activity, { ...rendered, take: null }, async (client, guarded, contextual) => {
      await persistAssistantReply({
        id: assistantMessageId,
        chatId,
        speakerCharacterId: characterId,
        promptMessageId,
        content: full,
        meta: contextual ? { ...replyMeta, contextual } : guarded ? { ...replyMeta, intimate: guarded } : replyMeta,
      }, client);
    });
  }
  return persisted ? null : "activity_evidence_changed";
}
