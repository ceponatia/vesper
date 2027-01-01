"use client";

import { ChatScenarioModal } from "@/components/characters/chat-scenario-modal";
import { ChatStateToolsModal } from "@/components/characters/chat-state-tools";
import type { ChatRosterMember, ChatStateSnapshot } from "@/lib/client/api";

interface SnapshotEditor {
  open: boolean;
  onClose: () => void;
  onSaved: (snapshot: ChatStateSnapshot) => void;
}

/** Controlled character and scenario sheets; the caller owns fetch, save reconciliation, and chat-switch reset. */
export function ChatConversationCharacterTools({
  chatId, who, roster, snapshot, stateTools, memberTools, scenario, onPresenceChanged,
}: {
  chatId: string;
  who: string;
  roster: readonly ChatRosterMember[];
  snapshot: ChatStateSnapshot | null;
  stateTools: SnapshotEditor;
  memberTools: (Omit<SnapshotEditor, "open"> & { member: ChatRosterMember; snapshot: ChatStateSnapshot }) | null;
  scenario: SnapshotEditor;
  onPresenceChanged: () => void;
}) {
  return (
    <>
      {snapshot ? (
        <ChatStateToolsModal
          {...stateTools}
          chatId={chatId}
          who={who}
          characterId={roster[0]?.characterId}
          presence={roster.length > 1 ? roster[0]?.presence : undefined}
          onPresenceChanged={onPresenceChanged}
          snapshot={snapshot}
        />
      ) : null}

      {/* Per-character sheet: a roster member's own state,
          fetched fresh on open and edited via characterId targeting. */}
      {memberTools ? (
        <ChatStateToolsModal
          open
          onClose={memberTools.onClose}
          chatId={chatId}
          who={memberTools.member.name}
          characterId={memberTools.member.characterId}
          presence={roster.length > 1 ? memberTools.member.presence : undefined}
          onPresenceChanged={onPresenceChanged}
          snapshot={memberTools.snapshot}
          onSaved={memberTools.onSaved}
        />
      ) : null}

      {snapshot ? (
        <ChatScenarioModal
          {...scenario}
          chatId={chatId}
          who={who}
          snapshot={snapshot}
        />
      ) : null}
    </>
  );
}
