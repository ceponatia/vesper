"use client";

import type { ComponentProps } from "react";
import { Button } from "@/components/ui/button";
import { ConfirmDialog } from "@/components/ui/confirm-dialog";
import { Dialog } from "@/components/ui/dialog";
import { Textarea } from "@/components/ui/textarea";
import { RenameDialog } from "./chat-conversation-menu";

/** Conversation-level operations; draft, busy, and open values stay with the chat reset owner. */
export function ChatConversationDialogs({ who, simRouted, deletion, rename, remember }: {
  who: string;
  simRouted: boolean;
  deletion: Pick<ComponentProps<typeof ConfirmDialog>, "open" | "busy" | "onClose" | "onConfirm">;
  rename: ComponentProps<typeof RenameDialog> | null;
  remember: {
    open: boolean;
    busy: boolean;
    text: string;
    onClose: () => void;
    onChange: (text: string) => void;
    onSave: () => void;
  };
}) {
  return (
    <>
      <ConfirmDialog
        open={deletion.open}
        onClose={deletion.onClose}
        onConfirm={deletion.onConfirm}
        title="Delete this chat?"
        confirmLabel="Delete chat"
        busy={deletion.busy}
      >
        <div className="flex flex-col gap-3 text-sm text-paper-400">
          <p>
            This deletes the conversation and its memory: the transcript, the running summary, {who}&rsquo;s
            disposition (regard, mood, scenario), and everything {who}
            {/* String-expression children: swc in next 16.2.x drops the leading space of a multi-line JSX text node
                containing an HTML entity (swc#11521; fixed in next 16.3.0). */}
            {" remembers about you from it. Archiving keeps all of that — this can’t be undone."}
          </p>
          {/* A world-bound chat owns its
              world 1:1, and the world is hard-deleted with it — say so here too. */}
          {simRouted ? (
            <p>
              This conversation has its own world, and the world goes with it: its people, places, and everything
              that has happened there.
            </p>
          ) : null}
          <p className="text-xs text-paper-500">Generated scene images are kept — find them in the Gallery.</p>
        </div>
      </ConfirmDialog>

      {rename ? (
        <RenameDialog
          {...rename}
        />
      ) : null}

      <Dialog
        open={remember.open}
        onClose={() => {
          if (!remember.busy) remember.onClose();
        }}
        title="Remember this"
        footer={
          <div className="flex justify-end gap-2">
            <Button onClick={remember.onClose} disabled={remember.busy}>
              Cancel
            </Button>
            <Button variant="primary" busy={remember.busy} onClick={remember.onSave} disabled={!remember.text.trim()}>
              Remember
            </Button>
          </div>
        }
      >
        <div className="flex flex-col gap-2">
          <p className="text-sm text-paper-400">
            {who} will always keep this in mind — it outranks anything picked up in play, and only you can change it.
          </p>
          <Textarea
            rows={3}
            value={remember.text}
            maxLength={500}
            onChange={(e) => remember.onChange(e.target.value)}
            placeholder="e.g. I'm allergic to peanuts. / My brother's name is Jonas."
            autoFocus
          />
        </div>
      </Dialog>
    </>
  );
}
