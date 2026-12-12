"use client";

import { useRef, useState, type ReactNode } from "react";
import { charactersApi, itemsApi, locationsApi, socialCardsApi, type ApiResult, type Visibility } from "@/lib/client/api";
import { ControlCell } from "@/components/ui/control-row";
import { Button, type ButtonSize } from "@/components/ui/button";
import type { ActionMenuItem } from "@/components/ui/action-menu";
import { ConfirmDialog } from "@/components/ui/confirm-dialog";
import { useToast } from "@/components/ui/toast";
import {
  CHARACTER_PUBLISH_CONFIRM,
  CLONE_DISCLOSURE,
  MADE_PRIVATE_TOAST,
  PUBLISHED_TOAST,
  publishConfirmRequired,
  type ShareableKind,
} from "./publish-disclosure";

export type { ShareableKind };

// The toggle reads only `ok` — each kind's PATCH returns its own envelope
// (a character's carries the saved profile), so the shared shape is the widest one.
const updaters: Record<ShareableKind, (id: string, body: unknown) => Promise<ApiResult<unknown>>> = {
  character: charactersApi.update,
  location: locationsApi.update,
  item: itemsApi.update,
  social_card: socialCardsApi.update,
};

/**
 * Publish / un-publish a shareable entity. Public ⇒ discoverable
 * and **copyable** by anyone (copy-on-use: they get an owned copy, never a live
 * reference to yours). An independent action, not part of the editor's save —
 * it owns the visibility state once mounted.
 *
 * Publishing a **character** — the only kind carrying private authored
 * fields, and the only irreversible direction — routes through a
 * confirmation naming what a copy takes (full profile, images) and what
 * unpublishing can't undo. This disclosure lives at the publishing decision;
 * other kinds retain a brief inline notice before their one-click action. Copy and flow rule
 * both live in `./publish-disclosure` so a test pins them.
 */
export function PublishToggle({ kind, id, visibility, onChanged, renderAction, size = "sm" }: {
  kind: ShareableKind; id: string; visibility: Visibility; onChanged?: () => void;
  size?: ButtonSize;
  renderAction?: (action: ActionMenuItem) => ReactNode;
}) {
  const toast = useToast();
  const [current, setCurrent] = useState<Visibility>(visibility);
  const [busy, setBusy] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const trigger = useRef<HTMLElement | null>(null);
  const isPublic = current === "public";
  const next: Visibility = isPublic ? "private" : "public";
  // Whether this *kind* can ever ask to confirm — the dialog is mounted only
  // then, so an item's toggle never carries the character copy in its tree.
  const confirmable = publishConfirmRequired(kind, "public");
  const action: ActionMenuItem = {
    label: isPublic ? "● Public" : "Publish",
    busy: busy && !confirming,
    hasPopup: confirmable && !isPublic ? "dialog" : undefined,
    title: isPublic ? "Public — discoverable and copyable by anyone. Click to make private." : "Private — only you. Click to publish.",
    onSelect: () => {
      trigger.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
      if (publishConfirmRequired(kind, next)) setConfirming(true);
      else void apply();
    },
  };

  async function apply() {
    setBusy(true);
    const result = await updaters[kind](id, { visibility: next });
    setBusy(false);
    if (!result.ok) {
      // Confirm stays open on failure so the author can retry without re-reading it.
      toast.push({ title: "Couldn't change visibility", description: result.error.message, tone: "error" });
      return;
    }
    setConfirming(false);
    setCurrent(next);
    onChanged?.();
    toast.push({
      title: next === "public" ? "Published" : "Made private",
      description: next === "public" ? PUBLISHED_TOAST[kind] : MADE_PRIVATE_TOAST,
      tone: "success",
    });
  }

  return (
    <>
      <ControlCell note={!confirmable
        ? <p className="max-w-52 text-xs text-paper-500">{CLONE_DISCLOSURE[kind]}</p>
        : null}>
        {(descriptionId) => renderAction ? renderAction(action) : (
          <Button
            variant="ghost"
            size={size}
            busy={action.busy}
            onClick={action.onSelect}
            aria-describedby={descriptionId}
            aria-haspopup={action.hasPopup}
            title={action.title}
          >
            {action.label}
          </Button>
        )}
      </ControlCell>
      {confirmable ? (
        <ConfirmDialog
          open={confirming}
          onClose={() => { setConfirming(false); trigger.current?.focus(); }}
          onConfirm={() => void apply()}
          title={CHARACTER_PUBLISH_CONFIRM.title}
          cancelLabel={CHARACTER_PUBLISH_CONFIRM.cancelLabel}
          confirmLabel={CHARACTER_PUBLISH_CONFIRM.confirmLabel}
          tone="primary"
          busy={busy}
        >
          <div className="flex flex-col gap-2">
            {CHARACTER_PUBLISH_CONFIRM.paragraphs.map((paragraph) => (
              <p key={paragraph}>{paragraph}</p>
            ))}
          </div>
        </ConfirmDialog>
      ) : null}
    </>
  );
}
