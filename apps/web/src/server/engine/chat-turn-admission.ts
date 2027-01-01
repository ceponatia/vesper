import type { ChatActionId, DiagnosticSink } from "@/contracts";
import {
  isEmptyChatMessageMeta,
  serializeChatMessageMeta,
  userLineMeta,
  type ChatMessageMeta,
} from "@/contracts/turns/chat-message-meta";
import { newId } from "@/lib/ids";
import { characterChatMessages, db } from "../db";
import { chatAttachmentPaths, claimChatAttachments, deleteChatUploads } from "../images";
import type { ExchangeTrace } from "./chat-exchange-trace";
import {
  lastAssistantMessage,
  loadMessageAttachments,
  mergeMessageMetaColumn,
  messageBefore,
  resolveRerunTarget,
} from "./chat-reply-store";
import type { ChatExchangeKind, SubmitChatMessageInput, SubmitChatMessageResult } from "./chat-turn-types";
import { CHAT_ATTACHMENTS_MAX, describeChatPhotos } from "./chat-vision";

/** A synthetic, non-persisted cue that gives the model a turn to respond to when the character opens the scene. */
const OPENING_CUE = "(Open the scene. Speak first, in character.)";
/** Synthetic cue for a "go on" continue beat — never persisted into history. */
const CONTINUE_CUE = "(Continue naturally from your last line — one more beat. Do not repeat yourself, and do not speak for the player.)";

export interface ChatRetakeTarget {
  id: string;
  content: string;
  meta: ChatMessageMeta;
}

type AttachmentFiles = { id: string; path: string }[];

type ResolvedChatExchangeRows =
  | Extract<SubmitChatMessageResult, { ok: false }>
  | {
      ok: true;
      promptMessageId: string | null;
      assistantMessageId: string;
      playerContent: string;
      syntheticCue: string | null;
      regenerateTarget: ChatRetakeTarget | null;
      effectiveKind: ChatExchangeKind;
      /** Assistant successors deleted by a rerun; no successors means no snapshot rollback. */
      rerunDeletedAssistantIds: string[];
      attachmentFiles: AttachmentFiles;
      narratorInput: boolean;
      actionBeatId: ChatActionId | null;
    };

/** Resolve the exchange's rows while its caller holds the per-chat lock. */
export async function resolveChatExchangeRows(
  input: Pick<
    SubmitChatMessageInput,
    "chatId" | "kind" | "content" | "inputMode" | "attachmentIds" | "action" | "targetMessageId"
  >,
  sink: DiagnosticSink,
  exchangeTrace: ExchangeTrace,
): Promise<ResolvedChatExchangeRows> {
  const { chatId, kind } = input;
  let promptMessageId: string | null = null;
  let playerContent = "";
  let assistantMessageId = newId();
  /** The synthetic cue appended to history when there is no player line this turn. */
  let syntheticCue: string | null = null;
  /** For regenerate: the current (soon-to-be-old) reply text on the row. */
  let regenerateTarget: ChatRetakeTarget | null = null;
  let effectiveKind: ChatExchangeKind = kind;
  /** For rerun: the assistant successors deleted this exchange (their memory is retracted). */
  let rerunDeletedAssistantIds: string[] = [];
  let attachmentFiles: AttachmentFiles = [];
  /** Narrator-mode input: the line is story narration, not the player's POV. */
  const narratorInput = kind === "send" && input.inputMode === "narrator";
  /**
   * For an action beat: the tapped chip. Set for a fresh
   * `action_beat`, or recovered from the reply's meta when regenerating one. Drives the
   * register-aware cue + the deterministic effect, both applied below once the recent
   * replies (the apart/co-present signal) and the drifted state are in hand.
   */
  let actionBeatId: ChatActionId | null = null;

  switch (kind) {
    case "send": {
      promptMessageId = newId();
      // Captured into a stable `const` for the closure below — `promptMessageId`
      // itself stays `string | null` by declared type, and a mutable `let`
      // loses its narrowing once captured by a nested function.
      const mintedPromptMessageId = promptMessageId;
      playerContent = input.content ?? "";
      await exchangeTrace.time("admission.user_line", "admission", async () => {
        // Claim attachments against this chat's ready uploads BEFORE the insert
        // (anchor_message_id carries no FK, so order is free) — foreign/unknown ids
        // drop silently, and the surviving ids ride the line's meta for the client.
        attachmentFiles = await claimChatAttachments(
          chatId,
          mintedPromptMessageId,
          (input.attachmentIds ?? []).slice(0, CHAT_ATTACHMENTS_MAX),
        );
        const sendMeta = userLineMeta({
          attachmentIds: attachmentFiles.map((f) => f.id),
          ...(narratorInput ? { inputMode: "narrator" as const } : {}),
          traceId: exchangeTrace.traceId,
        });
        await db()
          .insert(characterChatMessages)
          .values({
            id: mintedPromptMessageId,
            chatId,
            role: "user",
            content: playerContent,
            ...(isEmptyChatMessageMeta(sendMeta) ? {} : { meta: serializeChatMessageMeta(sendMeta) }),
          });
      });
      break;
    }
    case "open": {
      syntheticCue = OPENING_CUE;
      break;
    }
    case "continue": {
      syntheticCue = CONTINUE_CUE;
      break;
    }
    case "action_beat": {
      // No player line: the chip id builds a register-aware cue + a deterministic
      // effect (both applied below). A missing/invalid id degrades to a plain continue.
      actionBeatId = input.action ?? null;
      if (!actionBeatId) {
        syntheticCue = CONTINUE_CUE;
        effectiveKind = "continue";
      }
      break;
    }
    case "regenerate": {
      const target = await lastAssistantMessage(chatId, sink);
      if (!target || target.meta.scenarioOpening) {
        return { ok: false, code: "nothing_to_regenerate", message: "there is no reply to regenerate yet" };
      }
      // `narratorRun` travels with the content it produced: when this take becomes
      // the first browsable historical entry below, it keeps its own provenance.
      regenerateTarget = { id: target.id, content: target.content, meta: target.meta };
      assistantMessageId = target.id;
      const prev = await messageBefore(chatId, target);
      if (prev?.role === "user") {
        promptMessageId = prev.id;
        playerContent = prev.content;
      } else if (target.meta.actionBeat) {
        // The reply being regenerated was an action beat — reproduce its chip so the
        // register cue + deterministic effect land again (state rolls back to the
        // pre-effect snapshot first, so a retake re-applies exactly once, never doubles).
        actionBeatId = target.meta.actionBeat;
        effectiveKind = "action_beat";
      } else {
        // The reply being regenerated was itself an opening/continue beat.
        syntheticCue = prev ? CONTINUE_CUE : OPENING_CUE;
        effectiveKind = prev ? "continue" : "open";
      }
      break;
    }
    case "rerun": {
      // Atomic snip (data-loss-rerun fix): under the lock we already hold, validate
      // and delete ONLY the target's successors in one transaction — nothing is
      // modified if the target is missing / not a player line. The target row itself
      // is reused as the prompt guard, never deleted or re-inserted. From here a rerun
      // behaves exactly like `send` (fresh assistant id, pulse runs, guarded persist);
      // effectiveKind stays "rerun" — neither "open" nor "continue" — so the
      // `opening`/`skipPulse` flags below both stay false.
      const resolved = await resolveRerunTarget(chatId, input.targetMessageId);
      if (!resolved.ok) {
        return { ok: false, code: resolved.code, message: resolved.message };
      }
      promptMessageId = resolved.target.id;
      playerContent = resolved.target.content;
      rerunDeletedAssistantIds = resolved.deletedAssistantIds;
      // Snipped user lines take their attached photos with them — player content,
      // never Gallery survivors. Fire-and-forget: the transcript rows are already gone.
      if (resolved.deletedIds.length) void deleteChatUploads(chatId, resolved.deletedIds);
      break;
    }
  }

  return {
    ok: true,
    promptMessageId,
    assistantMessageId,
    playerContent,
    syntheticCue,
    regenerateTarget,
    effectiveKind,
    rerunDeletedAssistantIds,
    attachmentFiles,
    narratorInput,
    actionBeatId,
  };
}

/** Reuse the prompting line's vision read, or describe and merge its photos once. */
export async function describeChatTurnAttachments(args: {
  chatId: string;
  kind: ChatExchangeKind;
  promptMessageId: string | null;
  attachmentFiles: AttachmentFiles;
  narratorInput: boolean;
  sink: DiagnosticSink;
}): Promise<{ attachmentDescriptions: string[] | null; narratorInput: boolean }> {
  const { chatId, kind, promptMessageId, sink } = args;
  let { attachmentFiles, narratorInput } = args;
  let attachmentDescriptions: string[] | null = null;
  // Regenerate/rerun reuse the prompting line's stored attachments (+ any stored
  // vision read); a fresh send describes them here. ONE batched vision call per
  // message, persisted onto the line's meta so a retake never re-spends — but a
  // DEGRADED read is deliberately not persisted, so a later retake retries it.
  if (promptMessageId && kind !== "send") {
    const stored = await loadMessageAttachments(chatId, promptMessageId, sink);
    attachmentFiles = await chatAttachmentPaths(chatId, stored.ids);
    // A stored read only holds if every attachment still resolves — else re-describe.
    attachmentDescriptions =
      stored.descriptions && attachmentFiles.length === stored.ids.length ? stored.descriptions : null;
    // A regenerate/rerun of a narrator-mode line keeps its register (the stored meta).
    narratorInput = stored.narrator;
  }
  if (attachmentFiles.length && !attachmentDescriptions) {
    const read = await describeChatPhotos({ files: attachmentFiles, sink });
    attachmentDescriptions = read.descriptions;
    if (!read.degraded && promptMessageId) {
      // MERGE the attachments key in — this line's `inputMode` (and everything else
      // on its bag) must survive. A whole-bag `.set()` here silently turned a saved
      // narrator line back into player speech on the next rerun.
      await mergeMessageMetaColumn(
        chatId,
        promptMessageId,
        userLineMeta({
          attachmentIds: attachmentFiles.map((f) => f.id),
          attachmentDescriptions: read.descriptions,
        }),
      );
    }
  }

  return { attachmentDescriptions, narratorInput };
}
