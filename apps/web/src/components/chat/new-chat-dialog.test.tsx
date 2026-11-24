// @vitest-environment jsdom
// Regression for D-398: closing the picker cancels a pending search before a quick reopen.
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { useState, type ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  characters: vi.fn(),
  presets: vi.fn(),
  create: vi.fn(),
  comparison: vi.fn(),
  push: vi.fn(),
}));

vi.mock("next/navigation", () => ({ useRouter: () => ({ push: mocks.push }) }));
vi.mock("@/components/hooks/use-is-admin", () => ({ useIsAdmin: () => false }));
vi.mock("@/components/ui/dialog", () => ({
  Dialog: ({ open, children, footer }: { open: boolean; children: ReactNode; footer: ReactNode }) =>
    open ? <div>{children}{footer}</div> : null,
}));
vi.mock("@/components/ui/entity-image", () => ({ EntityImage: () => null }));
vi.mock("@/lib/api-engine-comparison", () => ({ engineComparisonApi: { start: mocks.comparison } }));
vi.mock("@/lib/client/api", () => ({
  charactersApi: { list: mocks.characters },
  chatPresetsApi: { list: mocks.presets },
  chatsApi: { create: mocks.create },
}));

import { NewChatDialog } from "./new-chat-dialog";

function DialogHarness() {
  const [open, setOpen] = useState(true);
  return (
    <>
      <button type="button" onClick={() => setOpen(true)}>Reopen</button>
      <NewChatDialog open={open} onClose={() => setOpen(false)} />
    </>
  );
}

beforeEach(() => {
  vi.useFakeTimers();
  mocks.characters.mockReset();
  mocks.presets.mockReset();
  mocks.create.mockReset();
  mocks.comparison.mockReset();
  mocks.push.mockReset();
  mocks.characters.mockResolvedValue({ ok: true, data: [] });
  mocks.presets.mockResolvedValue({ ok: true, data: [] });
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

describe("new conversation search (D-398)", () => {
  it("trims a debounced query and discards a pending replacement when reopened", async () => {
    render(<DialogHarness />);
    await act(async () => { await Promise.resolve(); });
    expect(mocks.characters).toHaveBeenLastCalledWith({});

    const search = screen.getByPlaceholderText("Search characters…");
    if (!(search instanceof HTMLInputElement)) throw new Error("missing character search input");
    fireEvent.change(search, { target: { value: "  Iris  " } });
    expect(search.value).toBe("  Iris  ");
    await act(async () => { await vi.advanceTimersByTimeAsync(249); });
    expect(mocks.characters).toHaveBeenCalledTimes(1);
    await act(async () => { await vi.advanceTimersByTimeAsync(1); });
    expect(mocks.characters).toHaveBeenLastCalledWith({ q: "Iris" });

    fireEvent.change(search, { target: { value: "Nora" } });
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    fireEvent.click(screen.getByRole("button", { name: "Reopen" }));
    await act(async () => { await Promise.resolve(); });
    expect(mocks.characters).toHaveBeenLastCalledWith({});
    await act(async () => { await vi.advanceTimersByTimeAsync(250); });
    expect(mocks.characters).not.toHaveBeenCalledWith({ q: "Nora" });
  });
});
