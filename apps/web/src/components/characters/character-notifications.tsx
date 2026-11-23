"use client";

import { useCallback, useEffect, useId, useRef, useState } from "react";
import { z } from "zod";
import { Button } from "@/components/ui/button";
import { parseOr } from "@/lib/parse";
import {
  CharacterGenerationFailure,
  characterGenerationIssue,
} from "./character-generation-status";
import type { CharacterGeneration } from "./character-generation-record";
import { CharacterMediaStatus, useCharacterMediaStatus } from "./character-media-status";
import { characterMediaStatusView } from "./character-media-status-view";

const seenIdsSchema = z.array(z.string());
const failureId = (source: "forge" | "forge-retry" | "media", id: string) => `${source}:${id}`;

export function CharacterNotifications({
  ownerId, characterId, records, generationBlocked, generationUnavailable, onForgeRefresh, onForgeRetry, onForgeDismiss, onMediaRetry,
}: {
  ownerId: string;
  characterId: string;
  records: readonly CharacterGeneration[];
  generationBlocked: boolean;
  generationUnavailable: boolean;
  onForgeRefresh: () => Promise<boolean>;
  onForgeRetry: (record: CharacterGeneration) => Promise<boolean>;
  onForgeDismiss: (record: CharacterGeneration) => Promise<boolean>;
  onMediaRetry: () => void;
}) {
  const media = useCharacterMediaStatus(characterId);
  const storageKey = `vesper:character-notifications:${JSON.stringify([ownerId, characterId])}`;
  const [seen, setSeen] = useState<ReadonlySet<string> | null>(null);
  const [storageUnavailable, setStorageUnavailable] = useState(false);
  const [open, setOpen] = useState(false);
  const container = useRef<HTMLDivElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  const panelId = useId();
  const headingId = useId();

  const forgeFailures = records.flatMap((record) => {
    const issue = characterGenerationIssue(record);
    if (!issue) return [];
    const id = record.retryFailureId
      ? failureId("forge-retry", record.retryFailureId)
      : failureId("forge", record.id);
    return [{ id, record, issue }];
  });
  const mediaFailureIds = new Set(media.jobs
    .filter((job) => characterMediaStatusView(job).tone === "danger")
    .map((job) => failureId("media", job.id)));
  const unread = new Set(seen === null ? [] : [
    ...forgeFailures.map(({ id }) => id),
    ...mediaFailureIds,
  ].filter((id) => !seen.has(id)));

  useEffect(() => {
    let cancelled = false;
    void Promise.resolve().then(() => {
      if (cancelled) return;
      try {
        setSeen(new Set(parseOr(seenIdsSchema, localStorage.getItem(storageKey), [])));
      } catch {
        setSeen(new Set());
        setStorageUnavailable(true);
      }
    });
    function onStorage(event: StorageEvent) {
      if (event.key !== storageKey || event.newValue === null) return;
      const saved = parseOr(seenIdsSchema, event.newValue, []);
      setSeen((current) => new Set([...(current ?? []), ...saved]));
    }
    window.addEventListener("storage", onStorage);
    return () => {
      cancelled = true;
      window.removeEventListener("storage", onStorage);
    };
  }, [storageKey]);

  const close = useCallback(() => {
    setOpen(false);
    container.current?.querySelector<HTMLButtonElement>("[data-notifications-trigger]")?.focus();
  }, []);

  useEffect(() => {
    if (!open) return;
    panel.current?.focus();
    function onOutside(event: Event) {
      if (!container.current?.contains(event.target as Node)) setOpen(false);
    }
    function onEscape(event: KeyboardEvent) {
      if (event.key === "Escape" && !event.defaultPrevented) {
        event.preventDefault();
        close();
      }
    }
    document.addEventListener("pointerdown", onOutside);
    document.addEventListener("focusin", onOutside);
    document.addEventListener("keydown", onEscape);
    return () => {
      document.removeEventListener("pointerdown", onOutside);
      document.removeEventListener("focusin", onOutside);
      document.removeEventListener("keydown", onEscape);
    };
  }, [open, close]);

  function markSeen() {
    if (unread.size === 0) return;
    const next = new Set([...(seen ?? []), ...unread]);
    try {
      const saved = parseOr(seenIdsSchema, localStorage.getItem(storageKey), []);
      for (const id of saved) next.add(id);
      localStorage.setItem(storageKey, JSON.stringify([...next]));
      setStorageUnavailable(false);
    } catch {
      setStorageUnavailable(true);
    }
    setSeen(next);
  }

  return (
    <div ref={container} className="relative shrink-0">
      <Button
        data-notifications-trigger=""
        variant="quiet"
        size="sm"
        className="relative min-w-11"
        aria-label={unread.size ? `Character notifications, ${unread.size} unread` : "Character notifications"}
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-controls={open ? panelId : undefined}
        onClick={() => setOpen(!open)}
      >
        <svg aria-hidden="true" className="size-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round">
          <path d="M10 20a2 2 0 0 0 4 0M18 8a6 6 0 1 0-12 0c0 7-3 7-3 9h18c0-2-3-2-3-9Z" />
        </svg>
        {unread.size > 0 ? (
          <span aria-hidden="true" className="rounded-full bg-accent-500 px-1 text-[10px] leading-4 font-semibold text-ink-950">
            {unread.size}
          </span>
        ) : null}
      </Button>
      {open ? (
        <div
          ref={panel}
          id={panelId}
          role="dialog"
          aria-labelledby={headingId}
          tabIndex={-1}
          className="absolute top-full right-0 z-50 mt-1 flex max-h-[min(28rem,55dvh)] w-[min(25rem,calc(100vw-2rem))] flex-col rounded-card border border-ink-500 bg-ink-800 shadow-lift outline-none"
        >
          <div className="flex flex-wrap items-center justify-between gap-x-2 border-b border-ink-600 px-3 py-2">
            <h2 id={headingId} className="prose-display text-base">Recent activity</h2>
            <div className="flex flex-wrap gap-1">
              <Button size="sm" variant="quiet" aria-disabled={unread.size === 0} onClick={markSeen}>
                Mark all as seen
              </Button>
              <Button size="sm" variant="quiet" onClick={close}>Close</Button>
            </div>
            {storageUnavailable ? <p role="status" className="w-full text-xs text-warning">Seen status is only available while this page is open.</p> : null}
          </div>
          <div className="flex min-h-0 flex-col gap-4 overflow-y-auto p-3">
            {forgeFailures.length > 0 || generationUnavailable ? (
              <section aria-label="Forge activity" className="flex flex-col gap-2">
                <h3 className="text-sm font-medium text-paper-200">Forge activity</h3>
                {generationUnavailable ? (
                  <div role="status" className="flex flex-wrap items-center gap-2 text-xs text-warning">
                    <span>Saved generation status is temporarily unavailable.</span>
                    <Button size="sm" variant="quiet" onClick={() => { void onForgeRefresh(); }}>Retry Forge status</Button>
                  </div>
                ) : null}
                {forgeFailures.map(({ id, record, issue }) => (
                  <CharacterGenerationFailure
                    key={record.id}
                    record={record}
                    issue={issue}
                    unread={unread.has(id)}
                    blocked={generationBlocked}
                    onRetry={onForgeRetry}
                    onDismiss={onForgeDismiss}
                  />
                ))}
              </section>
            ) : null}
            <CharacterMediaStatus status={media}
              isUnread={(job) => unread.has(failureId("media", job.id))}
              onRetry={() => { setOpen(false); onMediaRetry(); }}
            />
          </div>
        </div>
      ) : null}
    </div>
  );
}
