// @vitest-environment jsdom
// Regression for #710: a new, incomplete Daily rhythm row survived blur/autosave and tab changes.
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { characterDetailSchema, type CharacterDetail } from "@/lib/client/api";
import { ScheduleEditor } from "./schedule-editor";
import { useAutosave } from "../hooks/use-autosave";
import { useCharacterAuthorDraft } from "./use-character-author-draft";

const update = vi.hoisted(() => vi.fn());

vi.mock("@/lib/client/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/client/api")>();
  return { ...actual, charactersApi: { ...actual.charactersApi, update } };
});

const savedRow = { startMinute: 540, endMinute: 1020, activity: "Morning shift", locationName: "Dockside Café", days: [1, 3], kind: "work" as const, outfitPresetId: "work-look" };
const detail: CharacterDetail = characterDetailSchema.parse({
  id: "iris",
  name: "Iris",
  updatedAt: "2026-10-05T12:00:00.000Z",
  authoringRevision: 1,
  visibility: "private",
  mine: true,
  profile: { schedule: [savedRow], outfits: [{ id: "work-look", name: "Work", items: [] }] },
});

function itemAt<T>(items: readonly T[], index: number): T {
  const item = items[index];
  if (item === undefined) throw new Error(`test fixture has no item at ${index}`);
  return item;
}

function RhythmDraftHarness({ delayMs = 20, onAction }: { delayMs?: number; onAction?: (value: string) => void }) {
  const [tab, setTab] = useState<"rhythm" | "profile">("rhythm");
  const author = useCharacterAuthorDraft("iris", "owner", detail, () => {});
  const autosave = useAutosave({ enabled: author.canAutosave, dirty: author.dirty, saving: author.saving, save: () => author.save({ silent: true }), signal: author.draft, delayMs });
  const draft = author.draft;
  if (!draft) return <p>Loading draft</p>;
  return (
    <div onBlur={autosave.onBlur}>
      <button type="button" onClick={() => setTab("rhythm")}>Rhythm tab</button>
      <button type="button" onClick={() => setTab("profile")}>Profile tab</button>
      <button type="button" onClick={() => author.changeDraft({ ...draft, name: "Iris Vale" })}>Rename character</button>
      <button type="button" onClick={() => author.changeDraft({ ...draft, profile: { ...draft.profile, schedule: Array.from({ length: 65 }, (_, index) => ({ startMinute: index, endMinute: index + 1, activity: `routine ${index}`, locationName: "home" })) } })}>Load 65-row schedule</button>
      <button type="button" onClick={() => author.changeDraft({ ...draft, profile: { ...draft.profile, schedule: draft.profile.schedule.slice(0, -1) } })}>Remove last schedule row</button>
      {tab === "rhythm" ? <ScheduleEditor schedule={draft.profile.schedule} outfitPresets={draft.profile.outfits} onChange={(schedule) => author.changeDraft({ ...draft, profile: { ...draft.profile, schedule } })} /> : <p>Profile panel</p>}
      <button type="button" onClick={() => { void author.save().then((saved) => onAction?.(saved ? "saved" : "blocked")); }}>Save</button>
      <button type="button" onClick={() => { void author.prepareAction().then((action) => onAction?.(action ? "ready" : "blocked")); }}>Prepare action</button>
      <output>{author.dirty ? "dirty" : "clean"}</output>
    </div>
  );
}

describe("Daily rhythm browser draft regression (#710)", () => {
  beforeEach(() => {
    localStorage.clear();
    update.mockReset();
  });

  afterEach(() => cleanup());

  it("keeps a partial row through blur, debounce, tab switching, explicit save, and navigation", async () => {
    const actions: string[] = [];
    const first = render(<RhythmDraftHarness onAction={(value) => actions.push(value)} />);
    await screen.findByRole("button", { name: "+ Add row" });
    fireEvent.click(screen.getByRole("button", { name: "+ Add row" }));
    const doing = itemAt(screen.getAllByLabelText("Doing"), 1);
    fireEvent.change(doing, { target: { value: "Late lunch" } });
    fireEvent.blur(doing);
    fireEvent.click(screen.getByRole("button", { name: "Profile tab" }));
    fireEvent.click(screen.getByRole("button", { name: "Rhythm tab" }));
    const restoredDoing = itemAt(screen.getAllByLabelText("Doing"), 1) as HTMLInputElement;
    expect(restoredDoing.value).toBe("Late lunch");
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    fireEvent.click(screen.getByRole("button", { name: "Prepare action" }));
    await waitFor(() => expect(actions).toEqual(["blocked", "blocked"]));
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(update).not.toHaveBeenCalled();
    expect(localStorage.getItem("vesper:character-author:owner:iris")).toContain("Late lunch");
    const leave = new Event("beforeunload", { cancelable: true });
    window.dispatchEvent(leave);
    expect(leave.defaultPrevented).toBe(true);
    first.unmount();
    render(<RhythmDraftHarness />);
    await screen.findByRole("button", { name: "+ Add row" });
    expect((itemAt(screen.getAllByLabelText("Doing"), 1) as HTMLInputElement).value).toBe("Late lunch");
  });

  it("settles an added-and-removed row after debounce without sending a PATCH", async () => {
    render(<RhythmDraftHarness />);
    await screen.findByRole("button", { name: "+ Add row" });
    fireEvent.click(screen.getByRole("button", { name: "+ Add row" }));
    fireEvent.click(itemAt(screen.getAllByRole("button", { name: "Remove schedule row" }), 1));
    await waitFor(() => expect(screen.getByText("clean")).toBeTruthy());
    expect(update).not.toHaveBeenCalled();
    expect(localStorage.getItem("vesper:character-author:owner:iris")).toBeNull();
  });

  it("sends complete rows with optional rhythm fields and retains them after a failed save for recovery", async () => {
    update.mockResolvedValue({ ok: false, error: { message: "offline", body: null } });
    const first = render(<RhythmDraftHarness delayMs={1500} />);
    await screen.findByRole("button", { name: "+ Add row" });
    fireEvent.click(screen.getByRole("button", { name: "+ Add row" }));
    const doing = itemAt(screen.getAllByLabelText("Doing"), 1);
    const where = itemAt(screen.getAllByLabelText("Where"), 1);
    fireEvent.change(doing, { target: { value: "Late lunch" } });
    fireEvent.change(where, { target: { value: "Market" } });
    fireEvent.change(itemAt(screen.getAllByLabelText("Kind"), 1), { target: { value: "meal" } });
    fireEvent.change(itemAt(screen.getAllByLabelText("Wearing"), 1), { target: { value: "work-look" } });
    fireEvent.click(itemAt(screen.getAllByRole("button", { name: "Mon" }), 1));
    fireEvent.blur(where);
    await waitFor(() => expect(update).toHaveBeenCalledOnce());
    expect(update.mock.calls[0]?.[1]).toMatchObject({ profile: { schedule: expect.arrayContaining([expect.objectContaining({ activity: "Late lunch", locationName: "Market", days: [1], kind: "meal", outfitPresetId: "work-look" })]) } });
    await waitFor(() => expect(localStorage.getItem("vesper:character-author:owner:iris")).toContain("Late lunch"));
    first.unmount();
    render(<RhythmDraftHarness delayMs={1500} />);
    await screen.findByRole("button", { name: "+ Add row" });
    expect((itemAt(screen.getAllByLabelText("Doing"), 1) as HTMLInputElement).value).toBe("Late lunch");
    expect((itemAt(screen.getAllByLabelText("Where"), 1) as HTMLInputElement).value).toBe("Market");
  });

  it("retains an over-budget schedule after rejection and saves the recovered draft after it is reduced to 64 rows", async () => {
    const message = "schedule may contain at most 64 distinct rows";
    update.mockResolvedValueOnce({
      ok: false,
      error: { message, body: { error: { code: "invalid_request", message } } },
    });
    const first = render(<RhythmDraftHarness delayMs={60_000} />);
    await screen.findByRole("button", { name: "+ Add row" });
    fireEvent.click(screen.getByRole("button", { name: "Load 65-row schedule" }));
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(update).toHaveBeenCalledOnce());
    expect(update.mock.calls[0]?.[1]).toMatchObject({ profile: { schedule: expect.any(Array) } });
    expect(update.mock.calls[0]?.[1].profile.schedule).toHaveLength(65);
    expect(screen.getByText("dirty")).toBeTruthy();
    await waitFor(() => expect(localStorage.getItem("vesper:character-author:owner:iris")).toContain("routine 64"));

    update.mockImplementationOnce((_id: unknown, patch: { name: string; profile: CharacterDetail["profile"] }) =>
      Promise.resolve({
        ok: true as const,
        data: {
          character: { ...detail, name: patch.name, profile: patch.profile, updatedAt: "2026-10-05T12:03:00.000Z", authoringRevision: 2 },
          diagnostics: [],
          materializedSuggestions: [],
        },
      }),
    );
    fireEvent.click(screen.getByRole("button", { name: "Remove last schedule row" }));
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(update).toHaveBeenCalledTimes(2));
    expect(update.mock.calls[1]?.[1].profile.schedule).toHaveLength(64);
    await waitFor(() => expect(screen.getByText("clean")).toBeTruthy());
    await waitFor(() => expect(localStorage.getItem("vesper:character-author:owner:iris")).toBeNull());
    first.unmount();
  });

  it("keeps a completed row entered during an in-flight save and sends it in the follow-up PATCH", async () => {
    const first = { resolve: undefined as ((value: unknown) => void) | undefined };
    update
      .mockImplementationOnce(() => new Promise((resolve) => { first.resolve = resolve; }))
      .mockImplementationOnce((_id: unknown, patch: { name: string; profile: CharacterDetail["profile"] }) =>
        Promise.resolve({
          ok: true,
          data: {
            character: { ...detail, name: patch.name, profile: patch.profile, updatedAt: "2026-10-05T12:02:00.000Z", authoringRevision: 3 },
            diagnostics: [],
            materializedSuggestions: [],
          },
        }));
    render(<RhythmDraftHarness />);
    await screen.findByRole("button", { name: "+ Add row" });
    fireEvent.click(screen.getByRole("button", { name: "Rename character" }));
    fireEvent.click(screen.getByRole("button", { name: "+ Add row" }));
    const doing = itemAt(screen.getAllByLabelText("Doing"), 1);
    const where = itemAt(screen.getAllByLabelText("Where"), 1);
    fireEvent.change(doing, { target: { value: "Late lunch" } });
    fireEvent.blur(doing);
    await waitFor(() => expect(update).toHaveBeenCalledOnce());
    expect(update.mock.calls[0]?.[1]).toMatchObject({ name: "Iris Vale", profile: { schedule: [savedRow] } });
    fireEvent.change(where, { target: { value: "Market" } });
    const resolveFirst = first.resolve;
    if (resolveFirst === undefined) throw new Error("the first PATCH did not start");
    resolveFirst({ ok: true, data: { character: { ...detail, name: "Iris Vale", updatedAt: "2026-10-05T12:01:00.000Z", authoringRevision: 2 }, diagnostics: [], materializedSuggestions: [] } });
    await waitFor(() => expect(update).toHaveBeenCalledTimes(2));
    expect(update.mock.calls[1]?.[1]).toMatchObject({ profile: { schedule: expect.arrayContaining([expect.objectContaining({ activity: "Late lunch", locationName: "Market" })]) } });
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(update).toHaveBeenCalledTimes(2);
  });

  it("sends the saved rhythm when a required field is temporarily cleared alongside another edit", async () => {
    update.mockResolvedValue({ ok: true, data: { character: { ...detail, name: "Iris Vale", updatedAt: "2026-10-05T12:01:00.000Z", authoringRevision: 2 }, diagnostics: [], materializedSuggestions: [] } });
    render(<RhythmDraftHarness />);
    await screen.findByRole("button", { name: "+ Add row" });
    fireEvent.click(screen.getByRole("button", { name: "Rename character" }));
    const doing = itemAt(screen.getAllByLabelText("Doing"), 0);
    fireEvent.change(doing, { target: { value: "" } });
    fireEvent.blur(doing);
    await waitFor(() => expect(update).toHaveBeenCalledOnce());
    expect(update.mock.calls[0]?.[1]).toMatchObject({ name: "Iris Vale", profile: { schedule: [savedRow] } });
    expect((itemAt(screen.getAllByLabelText("Doing"), 0) as HTMLInputElement).value).toBe("");
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(update).toHaveBeenCalledOnce();
  });
});
