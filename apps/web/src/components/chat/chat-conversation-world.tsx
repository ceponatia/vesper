"use client";

import type { ComponentProps } from "react";
import type { AsyncState } from "@/components/hooks/use-async";
import type { ChatWorld } from "@/lib/client/api";
import { Button } from "@/components/ui/button";
import { cx } from "@/components/ui/cx";
import { ChatClockCard } from "./chat-clock-card";
import { ChatWorldCard } from "./chat-world-card";

type WorldProjection = AsyncState<ChatWorld | null>;

/** The compact phone/tablet entry point to the World sheet. */
export function ChatWorldStrip({ world, worldClockLabel, onOpen }: {
  world: WorldProjection;
  worldClockLabel: string;
  onOpen: () => void;
}) {
  const worldLocationLabel = world.loading && world.data === null
    ? "Loading world…"
    : world.error
      ? "World temporarily unavailable"
      : world.data?.catchingUp
        ? "World catching up…"
        : world.data?.transit
          ? `Walking to ${world.data.transit.toLabel}`
          : world.data?.place?.label || "Whereabouts unknown";
  return (
    <button
      type="button"
      onClick={() => onOpen()}
      aria-label={`Open world — ${worldLocationLabel}${worldClockLabel ? `, ${worldClockLabel}` : ""}`}
      className="flex shrink-0 items-center gap-2 border-b border-ink-600 bg-ink-850/95 px-4 py-2 text-left transition-colors hover:bg-ink-800 lg:hidden"
    >
      <span
        className={cx(
          "size-2 shrink-0 rounded-full",
          world.error
            ? "bg-danger-400"
            : world.loading || world.data?.catchingUp
              ? "animate-pulse bg-accent-400"
              : "bg-accent-400",
        )}
        aria-hidden
      />
      <span className="min-w-0 flex-1 truncate text-xs text-paper-200">{worldLocationLabel}</span>
      {worldClockLabel ? <span className="shrink-0 text-[11px] text-paper-500">{worldClockLabel}</span> : null}
      <span className="shrink-0 text-xs text-accent-300">World ›</span>
    </button>
  );
}

/** The same clock and capability-gated World controls in both responsive surfaces. */
export function ChatConversationWorldDetails({ clock, world, showWorld, onWorldChanged }: {
  clock: ComponentProps<typeof ChatClockCard>;
  world: WorldProjection;
  showWorld: boolean;
  onWorldChanged: ComponentProps<typeof ChatWorldCard>["onWorldChanged"];
}) {
  return (
    <>
      <ChatClockCard {...clock} />
      {showWorld ? <ChatWorldSurface world={world} chatId={clock.chatId} archived={clock.archived}
        busy={clock.skipBusy} onWorldChanged={onWorldChanged} /> : null}
    </>
  );
}

function ChatWorldSurface({ world, chatId, archived, busy, onWorldChanged }: {
  world: WorldProjection;
  chatId: string;
  archived: boolean;
  busy: boolean;
  onWorldChanged: ComponentProps<typeof ChatWorldCard>["onWorldChanged"];
}) {
  return (
    <div className="flex flex-col gap-3">
      {world.loading && world.data === null ? (
        <div
          role="status"
          className="flex items-center gap-2 rounded-md border border-ink-600 bg-ink-850 px-3 py-2 text-sm text-paper-400"
        >
          <span className="size-2 animate-pulse rounded-full bg-accent-400" aria-hidden />
          Loading world…
        </div>
      ) : null}
      {world.error ? (
        <div
          role="alert"
          className="rounded-md border border-danger-500/35 bg-danger-500/10 px-3 py-2 text-sm text-paper-300"
        >
          <p className="font-medium text-paper-100">World temporarily unavailable</p>
          <p className="mt-0.5 text-xs text-paper-400">
            Your transcript is safe. Try the world projection again without leaving the conversation.
          </p>
          <div className="mt-2 flex items-center justify-between gap-2">
            <span className="truncate font-mono text-[10px] text-paper-600">{world.error.code}</span>
            <Button size="sm" variant="quiet" onClick={() => world.reload()}>
              Retry
            </Button>
          </div>
        </div>
      ) : null}
      {world.data ? (
        <ChatWorldCard
          chatId={chatId}
          world={world.data}
          archived={archived}
          busy={busy}
          onWorldChanged={onWorldChanged}
        />
      ) : null}
    </div>
  );
}
