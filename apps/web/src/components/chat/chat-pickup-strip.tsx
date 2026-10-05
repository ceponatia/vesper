"use client";

import { Button } from "@/components/ui/button";
import { CHAT_SKIP_MINUTES, formatChatMoment, type ChatSkipAmount } from "@/contracts";
import type { CalendarStart } from "@/lib/clock";
import { formatStoryClockShort, storyCalendarParams, storyClockAt } from "@/lib/simulation/clock";

/**
 * The reopen strip's four choices: Continue is the default no-op (`null` —
 * reopening never interrupts); the rest map to skip amounts. "Moments" is
 * deliberately absent here — it lives in the header menu's mid-conversation
 * options.
 */
const PICKUP_OPTIONS: { label: string; amount: ChatSkipAmount | null }[] = [
  { label: "Continue", amount: null },
  { label: "Later", amount: "hours" },
  { label: "Next morning", amount: "overnight" },
  { label: "Days later", amount: "days" },
];

/**
 * "Pick up:" strip shown above the composer on reopen — one compact row of
 * quiet chips, no modal, no forced choice. `onPick(null)` is the Continue
 * dismiss; a skip amount hands off to the time-skip call the host owns. With
 * `clock` given, each chip's title names the landing on the story calendar
 * ("→ Friday evening") so a skip is never a leap in the dark.
 */
export function ChatPickupStrip({
  compact = false,
  who,
  busy,
  clock,
  simClock = null,
  onPick,
  onInitiative,
}: {
  compact?: boolean;
  who: string;
  busy: boolean;
  /** Current story clock + anchor, for the landing preview on each chip. */
  clock?: { clockMinutes: number; calendarStart: CalendarStart };
  /** The sim world clock for a routed chat — landings preview in WORLD time. */
  simClock?: { storySecond: number; calendarStart: { year: number; month: number; day: number } | null } | null;
  onPick: (amount: ChatSkipAmount | null) => void;
  /** Reopen-opener initiative: the character reaches out first. */
  onInitiative?: () => void;
}) {
  const landing = (amount: ChatSkipAmount | null): string | undefined => {
    if (!amount) return undefined;
    if (simClock != null) {
      const landed = simClock.storySecond + CHAT_SKIP_MINUTES[amount] * 60;
      if (simClock.calendarStart != null) {
        const params = storyCalendarParams(landed, simClock.calendarStart);
        return `→ ${formatChatMoment(params.clockMinutes, params.calendarStart)}`;
      }
      return `→ ${formatStoryClockShort(storyClockAt(landed))}`;
    }
    return clock ? `→ ${formatChatMoment(clock.clockMinutes + CHAT_SKIP_MINUTES[amount], clock.calendarStart)}` : undefined;
  };
  // Options that actually skip time, for the caption row below (Continue has no landing).
  const landings = clock || simClock != null ? PICKUP_OPTIONS.filter((opt) => opt.amount !== null) : [];
  return (
    <div className="flex flex-col gap-0.5">
      <div role="group" aria-label={`Pick up with ${who}`} className={compact ? "grid grid-cols-2 gap-1.5" : "flex flex-wrap items-center gap-1.5"}>
        <span className={compact ? "col-span-2 text-xs text-paper-500" : "text-xs text-paper-500"}>Pick up:</span>
        {PICKUP_OPTIONS.map((opt) => (
          <Button style={compact ? { height: "auto", minHeight: 44, gap: 2 } : undefined} className={compact ? "flex-col items-start px-2 py-2 text-left" : undefined} key={opt.label} size="sm" variant="quiet" disabled={busy} title={landing(opt.amount)} onClick={() => onPick(opt.amount)}>
            {opt.label}
            {compact && opt.amount ? <span className="text-[11px] text-paper-500">{landing(opt.amount)}</span> : null}
          </Button>
        ))}
        {onInitiative ? (
          <Button
            size="sm"
            variant="quiet"
            disabled={busy}
            onClick={onInitiative}
            title={`${who} reaches out first — with their own reasons`}
            className={compact ? "col-span-2 min-h-11 justify-start text-accent-300" : "text-accent-300"}
          >
            Let {who} start <span aria-hidden>✦</span>
          </Button>
        ) : null}
      </div>
      {/* Landing previews visible without hover (the title tooltips above are invisible on
          touch, so a phone tap used to commit to a skip blind). */}
      {!compact && landings.length > 0 ? (
        <div className="flex flex-wrap gap-x-2.5 gap-y-0.5 text-[10px] text-paper-600">
          {landings.map((opt) => (
            <span key={opt.label}>
              {opt.label} {landing(opt.amount)}
            </span>
          ))}
        </div>
      ) : null}
    </div>
  );
}
