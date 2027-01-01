"use client";

import type { ReactNode } from "react";
import type { ChatActionId } from "@/contracts";
import type { ChatStateSnapshot } from "@/lib/client/api";
import { ActionChips } from "@/components/characters/chat-status";
import { Button } from "@/components/ui/button";
import { MoodChip } from "@/components/ui/mood-chip";

/** The phone menu's continuation and composition controls. The conversation owns all actions and state. */
export function ChatMobileMenuActions({
  who, emotion, pickupControl, wantsSay, sending, lineCount, ready, canGoOn,
  showLegacySuggestions, actionBusy, narratorMode, attachmentCount, canAttachPhotos, attachBusy,
  onSpeak, onPrompt, onGoOn, onAction, onToggleNarrator, onAttach, onRemember,
}: {
  who: string;
  emotion: ChatStateSnapshot["emotion"] | null;
  pickupControl: ReactNode;
  wantsSay: boolean;
  sending: boolean;
  lineCount: number;
  ready: boolean;
  canGoOn: boolean;
  showLegacySuggestions: boolean;
  actionBusy: ChatActionId | null;
  narratorMode: boolean;
  attachmentCount: number;
  canAttachPhotos: boolean;
  attachBusy: boolean;
  onSpeak: () => void;
  onPrompt: () => void;
  onGoOn: () => void;
  onAction: (action: ChatActionId) => void;
  onToggleNarrator: () => void;
  onAttach: () => void;
  onRemember: () => void;
}) {
  return (
    <div className="flex flex-col gap-3 border-b border-ink-600 px-2 pt-1 pb-3">
      <section aria-label="Continue the conversation" className="flex flex-col gap-1.5">
        <h3 className="text-xs font-medium tracking-wide text-paper-400 uppercase">Continue</h3>
        {emotion !== null ? <MoodChip emotion={emotion} className="text-xs" /> : null}
        {pickupControl}
        {wantsSay && !sending ? (
          <Button variant="quiet" className="min-h-11 justify-start" onClick={onSpeak}>
            Let {who} speak
          </Button>
        ) : null}
        {lineCount === 0 ? (
          <Button variant="quiet" className="min-h-11 justify-start" disabled={sending || !ready} onClick={onPrompt}>
            Prompt {who}
          </Button>
        ) : canGoOn ? (
          <Button variant="quiet" className="min-h-11 justify-start" onClick={onGoOn}>Go on →</Button>
        ) : null}
        {showLegacySuggestions ? (
          <div aria-label="Suggestions" className="[&_button]:min-h-11"><ActionChips busy={actionBusy} disabled={sending} onAction={onAction} /></div>
        ) : null}
      </section>
      <section aria-label="Message options" className="flex flex-col gap-1.5">
        <h3 className="text-xs font-medium tracking-wide text-paper-400 uppercase">Message</h3>
        <Button variant="quiet" className="min-h-11 justify-start" disabled={!ready || attachmentCount > 0} aria-pressed={narratorMode}
          title={attachmentCount > 0 ? "Photos send as you — remove them to write narration" : undefined}
          onClick={onToggleNarrator}>
          {narratorMode ? "Write as: Narrator" : "Write as: You"}
        </Button>
        {attachmentCount > 0 ? <p className="text-xs text-paper-500">Remove the staged photos to write as the narrator.</p> : null}
        {canAttachPhotos ? (
          <Button variant="quiet" className="min-h-11 justify-start" disabled={!ready || attachBusy || attachmentCount >= 4 || narratorMode}
            title={narratorMode ? "Switch back to You to attach a photo" : "Up to 4 photos per message"}
            onClick={onAttach}>Attach a photo</Button>
        ) : null}
        {canAttachPhotos && (narratorMode || attachBusy || attachmentCount >= 4) ? (
          <p className="text-xs text-paper-500">{narratorMode ? "Switch back to You to attach a photo." : attachBusy ? "Uploading photos…" : "Four photos are staged. Remove one to attach another."}</p>
        ) : null}
        <Button variant="quiet" className="min-h-11 justify-start" disabled={!ready} onClick={onRemember}>Remember this…</Button>
      </section>
    </div>
  );
}
