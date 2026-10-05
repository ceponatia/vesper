// @vitest-environment jsdom
// Regression for #709: phone time choices need readable landings before committing a skip.
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import type { ComponentProps } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CHAT_DEFAULT_CALENDAR_START, CHAT_SKIP_MINUTES, formatChatMoment } from "@/contracts";
import { formatStoryClockShort, storyClockAt } from "@/lib/simulation/clock";
import { ChatPickupStrip } from "./chat-pickup-strip";
import { ConversationMenu } from "./chat-conversation-menu";

afterEach(() => cleanup());

function menuProps(): ComponentProps<typeof ConversationMenu> {
  return {
    chatModel: "", onChatModelChange: vi.fn(), hasState: true, archived: false,
    archiveBusy: false, skipBusy: false, onScenario: vi.fn(), onStateTools: vi.fn(),
    onRelationship: vi.fn(), onTimeSkip: vi.fn(), onRename: vi.fn(), onArchiveToggle: vi.fn(),
    onDelete: vi.fn(), onRoster: vi.fn(), privacyMode: false, onTogglePrivacy: vi.fn(),
  };
}

describe("phone time actions (#709)", () => {
  it("puts calendar landings inside compact choices and keeps Continue a no-op choice", () => {
    const onPick = vi.fn();
    const onInitiative = vi.fn();
    render(<ChatPickupStrip compact who="Iris" busy={false}
      clock={{ clockMinutes: 20 * 60, calendarStart: CHAT_DEFAULT_CALENDAR_START }}
      onPick={onPick} onInitiative={onInitiative} />);
    const nextMorning = screen.getByRole("button", { name: /^Next morning/ });
    expect(nextMorning.textContent).toContain(`→ ${formatChatMoment(20 * 60 + CHAT_SKIP_MINUTES.overnight, CHAT_DEFAULT_CALENDAR_START)}`);
    expect(screen.getByRole("button", { name: /^Later/ }).textContent).toContain("→");
    expect(screen.getByRole("button", { name: /^Days later/ }).textContent).toContain("→");
    fireEvent.click(screen.getByRole("button", { name: "Continue" }));
    fireEvent.click(nextMorning);
    expect(onPick.mock.calls).toEqual([[null], ["overnight"]]);
    fireEvent.click(screen.getByRole("button", { name: /Let Iris start/ }));
    expect(onInitiative).toHaveBeenCalledOnce();
  });

  it("uses world time for sim landings and blocks repeated pickup actions while busy", () => {
    const onPick = vi.fn();
    const onInitiative = vi.fn();
    const storySecond = 23 * 3600;
    const props = { compact: true, who: "Iris", onPick, onInitiative,
      clock: { clockMinutes: 60, calendarStart: CHAT_DEFAULT_CALENDAR_START },
      simClock: { storySecond, calendarStart: null } };
    const view = render(<ChatPickupStrip {...props} busy={false} />);
    const later = screen.getByRole("button", { name: /^Later/ });
    expect(later.textContent).toContain(`→ ${formatStoryClockShort(storyClockAt(storySecond + CHAT_SKIP_MINUTES.hours * 60))}`);
    fireEvent.click(later);
    expect(onPick).toHaveBeenCalledWith("hours");
    view.rerender(<ChatPickupStrip {...props} busy />);
    for (const button of screen.getAllByRole("button")) {
      expect((button as HTMLButtonElement).disabled).toBe(true);
      fireEvent.click(button);
    }
    expect(onPick).toHaveBeenCalledOnce();
    expect(onInitiative).not.toHaveBeenCalled();
  });

  it("keeps desktop pickup labels compact with separate readable previews", () => {
    render(<ChatPickupStrip who="Iris" busy={false}
      clock={{ clockMinutes: 0, calendarStart: CHAT_DEFAULT_CALENDAR_START }} onPick={vi.fn()} />);
    expect(screen.getByRole("button", { name: "Later" }).textContent).toBe("Later");
    expect(screen.getByText(/^Later →/)).toBeTruthy();
  });

  it("includes caller-owned mobile actions and visible time landings without changing skip dispatch", () => {
    const props = menuProps();
    const onTimeSkip = vi.fn();
    const onMessageOption = vi.fn();
    const view = render(<ConversationMenu {...props} onTimeSkip={onTimeSkip}
      mobileActions={<button type="button" onClick={onMessageOption}>Write as: You</button>}
      timeSkipLanding={(amount) => `landing-${amount}`} />);
    fireEvent.click(screen.getByRole("button", { name: "Write as: You" }));
    expect(onMessageOption).toHaveBeenCalledOnce();
    for (const amount of ["moments", "hours", "overnight", "days"] as const) {
      const label = screen.getByText(`→ landing-${amount}`);
      const button = label.closest("button");
      if (!button) throw new Error("landing is not inside its time choice");
      fireEvent.click(button);
      expect(onTimeSkip).toHaveBeenLastCalledWith(amount);
    }
    view.rerender(<ConversationMenu {...props} onTimeSkip={onTimeSkip} skipBusy timeSkipLanding={(amount) => `landing-${amount}`} />);
    const hours = screen.getByRole("button", { name: /Hours/ });
    expect((hours as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(hours);
    expect(onTimeSkip).toHaveBeenCalledTimes(4);
    view.rerender(<ConversationMenu {...props} archived />);
    expect(screen.queryByText("Let time pass")).toBeNull();
    expect(screen.getByRole("button", { name: "Restore" })).toBeTruthy();
  });
});
