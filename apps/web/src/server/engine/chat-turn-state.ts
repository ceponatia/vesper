import { characterProfileSchema, diag, emptyCharacterProfile, type DiagnosticSink } from "@/contracts";
import { parseOr } from "@/lib/parse";
import { log } from "../log";
import { deleteChatContactEventsForGuard } from "./chat-contact-events";
import type { ExchangeTrace } from "./chat-exchange-trace";
import { reconcileMessageMemory } from "./chat-memory";
import { deleteChatNpcSceneDecision } from "./chat-npc-scene-envelope";
import { CHAT_PERMISSION_ROLLBACK_FAILED, deleteChatPermissionEventsForGuards } from "./chat-permission-events";
import { decayExchangeFeeling, driftChatState, seedChatState, type ChatScenario, type ChatState } from "./chat-state";
import { loadPreExchangeScenario, loadPreExchangeState, rollbackScenario } from "./chat-state/snapshots";
import { loadChatScenario, loadChatState } from "./chat-state/store";
import type { ChatExchangeKind, ChatTurnMember, SubmitChatMessageInput } from "./chat-turn-types";

const describeError = (error: unknown): string => (error instanceof Error ? error.message : String(error));

// Restore the pre-exchange snapshot, or degrade to the current live state with a
// diagnostic when no snapshot was recorded. Shared by regenerate and an
// applicable rerun. A found `state: null` means the anchor was `{}` — a first
// exchange with no prior state — so drift re-seeds from the authored defaults below,
// exactly as the original first exchange did.
async function restoreChatTurnActor({
  chatId,
  characterId,
  sink,
}: {
  chatId: string;
  characterId: string;
  sink: DiagnosticSink;
}): Promise<{ state: ChatState | null; degraded: boolean }> {
  const restored = await loadPreExchangeState(chatId, characterId);
  if (restored.found) return { state: restored.state, degraded: false };
  sink.push(
    diag("warn", "chat_state.snapshot.missing", "no pre-exchange snapshot; regenerating without state rollback"),
  );
  return { state: await loadChatState(chatId, characterId, sink), degraded: true };
}

/** Load primary state; remove memory from a discarded take before the new recall. */
export async function loadChatTurnActorState(args: {
  chatId: string;
  characterId: string;
  kind: ChatExchangeKind;
  regenerateTargetId: string | undefined;
  rerunDeletedAssistantIds: readonly string[];
  sink: DiagnosticSink;
  exchangeTrace: ExchangeTrace;
}): Promise<{ storedState: ChatState | null; actorStateDegraded: boolean }> {
  const { chatId, characterId, kind, regenerateTargetId, rerunDeletedAssistantIds, sink, exchangeTrace } = args;
  let storedState: ChatState | null;
  /** Did the primary's state load degrade (#637 `actor_state` coverage)? */
  let actorStateDegraded = false;
  if (regenerateTargetId !== undefined) {
    const restored = await exchangeTrace.time("state.rollback", "prepare", () => restoreChatTurnActor({ chatId, characterId, sink }));
    storedState = restored.state;
    actorStateDegraded = restored.degraded;
    await reconcileMessageMemory(regenerateTargetId, sink);
  } else if (kind === "rerun" && rerunDeletedAssistantIds.length > 0) {
    // A successful rerun is necessarily the latest exchange: older targets are
    // rejected before mutation because this one-exchange anchor cannot restore them.
    // (A failed-reply rerun — no successors — skips the restore entirely: that
    // exchange never settled, so the live state IS the correct starting point.)
    const restored = await exchangeTrace.time("state.rollback", "prepare", () => restoreChatTurnActor({ chatId, characterId, sink }));
    storedState = restored.state;
    actorStateDegraded = restored.degraded;
    // Retract the extracted memory of every assistant reply this rerun deleted,
    // like regenerate does for the single old take.
    for (const deletedId of rerunDeletedAssistantIds) {
      await reconcileMessageMemory(deletedId, sink);
    }
  } else {
    if (kind === "rerun") {
      // The zero-successor rerun: no rollback to do — the failed exchange
      // never settled, so live state is already the right starting point.
      exchangeTrace.record({
        stage: "state.rollback",
        phase: "prepare",
        status: "skipped",
        reason: "policy:zero_successor_rerun",
      });
    }
    storedState = await exchangeTrace.time("state.load", "prepare", () => loadChatState(chatId, characterId, sink));
  }
  // `actor_state` coverage (#637): a fresh chat's null row seeds defaults —
  // that is a legitimately EMPTY state, never missing; a degraded rollback
  // (no pre-exchange snapshot found) is the one case this lane can actually
  // tell apart from an ordinary load.
  exchangeTrace.coverage(
    actorStateDegraded
      ? { family: "actor_state", status: "degraded", reason: "chat_state.snapshot.missing" }
      : { family: "actor_state", status: storedState === null ? "empty" : "present", count: storedState === null ? 0 : 1 },
  );

  return { storedState, actorStateDegraded };
}

/** Load the chat-wide cut under the exchange lock and prune a discarded take's ledgers. */
export async function loadChatTurnScenario(args: {
  chatId: string;
  assistantMessageId: string;
  exchangeGuardMessageId: string;
  rollback: boolean;
  sink: DiagnosticSink;
}): Promise<ChatScenario | null> {
  const { chatId, assistantMessageId, exchangeGuardMessageId, rollback, sink } = args;
  // --- The chat-wide scenario (followups ruling 8) --------------------------
  // Loaded once per exchange; regenerate/rerun roll it back with the state
  // (the clock tick, skip-note clear, scene merge and callback burn all undo —
  // but never the supporting cast; see rollbackScenario).
  let storedScenario = await loadChatScenario(chatId, sink);
  if (rollback) {
    const anchor = await loadPreExchangeScenario(chatId);
    if (anchor) storedScenario = rollbackScenario(anchor, storedScenario);
    // Restore the projection and remove the corresponding durable evidence
    // even if generation is disabled: toggling a flag cannot strand rows
    // written by the old take. Permission pruning fails closed because a
    // discarded grant would authorize later turns. The store retries; after
    // that, a failure refuses the retake instead of allowing a new reply.
    try {
      await deleteChatPermissionEventsForGuards(
        chatId,
        assistantMessageId === exchangeGuardMessageId
          ? [exchangeGuardMessageId]
          : [exchangeGuardMessageId, assistantMessageId],
      );
    } catch (error) {
      log.error("engine.chat", "chat permission ledger rollback failed", { error: describeError(error) });
      sink.push(
        diag(
          "error",
          CHAT_PERMISSION_ROLLBACK_FAILED,
          "discarded take's permission rows could not be removed; the retake is refused",
          { path: "chat.permission.rollback", context: { chatId } },
        ),
      );
      throw error;
    }
    try {
      await deleteChatContactEventsForGuard(chatId, exchangeGuardMessageId);
      // Regenerate reuses the assistant row, so its reply-side endings do
      // not disappear through the guard's FK as they would on a rerun.
      if (assistantMessageId !== exchangeGuardMessageId) {
        await deleteChatContactEventsForGuard(chatId, assistantMessageId);
      }
      // The old envelope on the reused row likewise has to go, or its
      // unique key would block the replacement take's envelope.
      await deleteChatNpcSceneDecision(chatId, assistantMessageId);
    } catch (error) {
      log.error("engine.chat", "chat contact ledger rollback failed", { error: describeError(error) });
    }
  }

  return storedScenario;
}

/** Restore or load each non-primary participant and catch up to the shared clock. */
export function loadChatTurnMembers(args: {
  roster: NonNullable<SubmitChatMessageInput["roster"]>;
  chatId: string;
  characterId: string;
  tickedClock: number;
  calendarStart: ChatScenario["calendarStart"];
  rollback: boolean;
  sink: DiagnosticSink;
}): Promise<ChatTurnMember[]> {
  const { roster, chatId, characterId, tickedClock, calendarStart, rollback, sink } = args;
  return Promise.all(
    roster
      .filter((m) => m.characterId !== characterId)
      .map(async (member) => {
        const memberProfile = parseOr(
          characterProfileSchema,
          member.profile ?? {},
          emptyCharacterProfile(),
          undefined,
          "characters.profile",
        );
        // Regenerate/rerun is roster-wide: every participant restores the same
        // exchange boundary before any drift or member-specific fan-out can run.
        const storedMember =
          rollback
            ? (await restoreChatTurnActor({ chatId, characterId: member.characterId, sink })).state
            : await loadChatState(chatId, member.characterId, sink);
        const preExchangeState = storedMember;
        const seededMember = storedMember ?? seedChatState(memberProfile);
        const caughtUp = driftChatState(seededMember, memberProfile, {
          clockMinutes: tickedClock,
          calendarStart,
        });
        const state = caughtUp.presence === "present" ? decayExchangeFeeling(caughtUp) : caughtUp;
        return {
          characterId: member.characterId,
          memoryGroupId: member.memoryGroupId,
          name: member.name,
          profile: memberProfile,
          preExchangeState,
          state,
        };
      }),
  );
}
