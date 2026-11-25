// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { characterDetailSchema, type CharacterDetail } from "@/lib/client/api";
import { characterEditorTabs, characterSheetScopes } from "@/lib/character-scopes";
import { ToastProvider } from "@/components/ui/toast";
import type { CharacterGeneration } from "./character-generation-record";
import type { CharacterProposal, CharacterReviewState } from "./character-proposals";

const mocks = vi.hoisted(() => ({
  get: vi.fn(), update: vi.fn(), start: vi.fn(), decide: vi.fn(),
  refresh: vi.fn(), retry: vi.fn(), dismiss: vi.fn(),
  active: null as CharacterGeneration | null,
}));

vi.mock("next/navigation", () => ({ useRouter: () => ({ push: vi.fn() }) }));
vi.mock("@/components/auth/auth-client", () => ({ useSession: () => ({ data: { user: { id: "owner" } } }) }));
vi.mock("@/lib/client/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/client/api")>();
  return {
    ...actual,
    charactersApi: { ...actual.charactersApi, get: mocks.get, update: mocks.update },
    characterMediaJobsApi: { ...actual.characterMediaJobsApi, list: vi.fn().mockResolvedValue({ ok: true, data: { jobs: [] } }) },
  };
});
// Stub generation at the authoring boundary: toolbar clicks still go through
// the real page's save/prepare queue and construct the real operation + scope.
vi.mock("./use-character-generation", () => ({
  useCharacterGeneration: () => ({
    active: mocks.active, records: [], unavailable: false,
    isRunning: () => mocks.active !== null,
    start: mocks.start, decide: mocks.decide, refresh: mocks.refresh,
    retry: mocks.retry, dismiss: mocks.dismiss,
  }),
}));
// Nested surfaces have their own suites; keep the real section navigation,
// Forge controls, Profile fields, review UI, autosave, menu, and bell here.
vi.mock("./relationships-editor", () => ({ RelationshipsEditor: vi.fn(() => null) }));
vi.mock("./portrait-studio", () => ({ PortraitStudio: vi.fn(() => null) }));
vi.mock("./character-chat", () => ({ CharacterChat: vi.fn(() => null) }));
vi.mock("./attribute-picker", () => ({ AttributePicker: vi.fn(() => null) }));
vi.mock("./outfit-editor", () => ({ OutfitEditor: vi.fn(() => null) }));

import { CharacterEditPage } from "./character-edit-page";

let saved: CharacterDetail;

function seedReview(review: CharacterReviewState) {
  localStorage.setItem("vesper:character-review:owner:iris", JSON.stringify({ revision: "fixture", data: review }));
}

function proposal(): CharacterProposal {
  const base = { name: saved.name, tags: saved.tags, profile: saved.profile, suggestedItems: [] };
  return {
    id: "profile-suggestion", label: "Profile rewrite", undo: false, base,
    proposed: { ...base, profile: { ...base.profile, bio: "Suggested biography" } },
  };
}

async function openEditor() {
  const view = render(<ToastProvider><CharacterEditPage characterId="iris" /></ToastProvider>);
  await waitFor(() => expect((screen.getByRole("button", { name: "Fill all blanks" }) as HTMLButtonElement).disabled).toBe(false));
  return view;
}

beforeEach(() => {
  localStorage.clear();
  window.history.replaceState(null, "", "/characters/iris");
  vi.clearAllMocks();
  vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
  saved = characterDetailSchema.parse({
    id: "iris", name: "Iris", mine: true, visibility: "private",
    updatedAt: "2026-11-23T12:00:00.000Z", authoringRevision: 1,
    profile: { creationBrief: "A harbor-master with dry humor.", bio: "Original biography" },
  });
  mocks.active = null;
  mocks.get.mockImplementation(async () => ({ ok: true, data: saved }));
  mocks.start.mockResolvedValue(true);
  mocks.update.mockImplementation(async (_id: string, patch: Partial<CharacterDetail>) => {
    saved = characterDetailSchema.parse({ ...saved, ...patch, authoringRevision: saved.authoringRevision + 1 });
    return { ok: true, data: { character: saved, diagnostics: [], materializedSuggestions: [] } };
  });
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("character editor controls (D-411)", () => {
  it("opens the icon-only menu by keyboard, restores focus, and keeps the adjacent bell usable", async () => {
    await openEditor();
    const trigger = screen.getByRole("button", { name: "Character actions" });
    expect(trigger.textContent).toBe("⋯");
    expect(screen.queryByRole("button", { name: "Publish" })).toBeNull();
    trigger.focus();
    fireEvent.keyDown(trigger, { key: "ArrowDown" });
    const menu = screen.getByRole("menu", { name: "Character actions" });
    const brief = within(menu).getByRole("menuitem", { name: "View original brief" });
    expect(document.activeElement).toBe(brief);
    expect(within(menu).getByRole("menuitem", { name: "Duplicate" })).toBeTruthy();
    expect(within(menu).getByRole("menuitem", { name: "Delete character" })).toBeTruthy();
    expect(within(menu).getByRole("separator")).toBeTruthy();
    expect(mocks.update).not.toHaveBeenCalled();
    expect(mocks.start).not.toHaveBeenCalled();
    fireEvent.keyDown(brief, { key: "Escape" });
    expect(screen.queryByRole("menu")).toBeNull();
    expect(document.activeElement).toBe(trigger);

    const bell = screen.getByRole("button", { name: "Character notifications" });
    expect(trigger.parentElement?.parentElement?.parentElement).toBe(bell.parentElement?.parentElement);
    fireEvent.click(bell);
    expect(await screen.findByText("No recent media jobs.")).toBeTruthy();
    fireEvent.keyDown(document.activeElement ?? bell, { key: "Escape" });
    expect(document.activeElement).toBe(bell);
  });

  it("views the unchanged read-only brief and returns to the menu trigger on dismissal", async () => {
    await openEditor();
    expect(screen.queryByLabelText("Original brief (read only)")).toBeNull();
    const trigger = screen.getByRole("button", { name: "Character actions" });
    fireEvent.click(trigger);
    fireEvent.click(screen.getByRole("menuitem", { name: "View original brief" }));
    const brief = screen.getByLabelText("Original brief (read only)") as HTMLTextAreaElement;
    expect(brief.value).toBe(saved.profile.creationBrief);
    expect(brief.readOnly).toBe(true);
    expect(screen.getByRole("button", { name: "Regenerate character suggestions" })).toBeTruthy();
    expect(mocks.start).not.toHaveBeenCalled();
    expect(mocks.update).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Close" }));
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(document.activeElement).toBe(trigger);
  });

  it("preserves the creation-brief entry point for a character without a saved brief", async () => {
    saved = { ...saved, profile: { ...saved.profile, creationBrief: "" } };
    window.history.replaceState(null, "", "/characters/iris?forge=1");
    await openEditor();
    const brief = screen.getByLabelText("Describe your character") as HTMLTextAreaElement;
    await waitFor(() => expect(brief.closest("details")?.open).toBe(true));
    expect(brief.readOnly).toBe(false);
    fireEvent.click(screen.getByRole("button", { name: "Character actions" }));
    expect(screen.queryByRole("menuitem", { name: "View original brief" })).toBeNull();
    fireEvent.keyDown(screen.getByRole("menu"), { key: "Escape" });
    fireEvent.change(brief, { target: { value: "A new harbor-master" } });
    fireEvent.click(screen.getByRole("button", { name: "Forge character" }));
    await waitFor(() => expect(mocks.start).toHaveBeenCalledWith(expect.objectContaining({ operation: "create", scope: null })));
  });

  it("opens the existing publish confirmation only on selection, then publishes only on confirmation", async () => {
    await openEditor();
    const trigger = screen.getByRole("button", { name: "Character actions" });
    fireEvent.click(trigger);
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(mocks.update).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("menuitem", { name: "Publish" }));
    expect(screen.getByText("Publish this character?")).toBeTruthy();
    expect(mocks.update).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Keep private" }));
    expect(document.activeElement).toBe(trigger);
    expect(mocks.update).not.toHaveBeenCalled();
    fireEvent.click(trigger);
    fireEvent.click(screen.getByRole("menuitem", { name: "Publish" }));
    fireEvent.click(screen.getByRole("button", { name: "Publish" }));
    await waitFor(() => expect(mocks.update).toHaveBeenCalledWith("iris", { visibility: "public" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    fireEvent.click(trigger);
    expect(screen.getByRole("menuitem", { name: "● Public" })).toBeTruthy();
  });

  it("keeps unpublishing available in the same menu for a public character", async () => {
    saved = { ...saved, visibility: "public" };
    await openEditor();
    fireEvent.click(screen.getByRole("button", { name: "Character actions" }));
    expect(mocks.update).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("menuitem", { name: "● Public" }));
    await waitFor(() => expect(mocks.update).toHaveBeenCalledWith("iris", { visibility: "private" }));
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it.each(characterEditorTabs)("keeps whole-character filling on %s and offers section tools only for supported scopes", async (tab) => {
    await openEditor();
    fireEvent.change(screen.getByLabelText("Character section"), { target: { value: tab } });
    const forge = within(screen.getByRole("group", { name: "Forge tools" }));
    expect(forge.getByText("Forge")).toBeTruthy();
    expect(forge.getByText("Whole character")).toBeTruthy();
    const isSection = characterSheetScopes.some((scope) => scope === tab);
    expect(forge.queryAllByRole("button").map((button) => button.textContent)).toEqual(
      isSection ? ["Fill in blanks", "Rewrite section", "Fill all blanks"] : ["Fill all blanks"],
    );
    if (isSection) {
      fireEvent.click(forge.getByRole("button", { name: "Fill in blanks" }));
      await waitFor(() => expect(mocks.start).toHaveBeenLastCalledWith(expect.objectContaining({ operation: "fill", scope: tab })));
      await waitFor(() => expect((forge.getByRole("button", { name: "Rewrite section" }) as HTMLButtonElement).disabled).toBe(false));
      fireEvent.click(forge.getByRole("button", { name: "Rewrite section" }));
      await waitFor(() => expect(mocks.start).toHaveBeenLastCalledWith(expect.objectContaining({ operation: "redraft", scope: tab })));
    }
    await waitFor(() => expect((forge.getByRole("button", { name: "Fill all blanks" }) as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(forge.getByRole("button", { name: "Fill all blanks" }));
    await waitFor(() => expect(mocks.start).toHaveBeenLastCalledWith(expect.objectContaining({ operation: "fill", scope: null })));
  });

  it("retains progress and disables Forge actions while whole-character filling is active", async () => {
    await openEditor();
    mocks.active = {
      id: "fill-all",
      ownerId: "owner",
      target: { kind: "character", id: "iris" },
      operation: "fill",
      scope: null,
      label: "missing character details",
      base: { name: saved.name, tags: saved.tags, profile: saved.profile, suggestedItems: [] },
      creationStart: null,
      source: { authoringRevision: saved.authoringRevision, imageId: null },
      status: "pending",
      result: null,
      error: null,
      retryOf: null,
      rootRunId: "fill-all",
      persisted: true,
      proposal: { revision: 1, status: "unresolved", choices: {}, appliedDraft: null, undo: null },
      createdAt: "2026-11-23T12:00:00.000Z",
      startedAt: saved.updatedAt,
      finishedAt: null,
    };
    fireEvent.change(screen.getByLabelText("Character section"), { target: { value: "personality" } });
    const controls = within(screen.getByRole("group", { name: "Forge tools" })).getAllByRole("button");
    expect(controls.every((button) => (button as HTMLButtonElement).disabled)).toBe(true);
    expect(screen.getByRole("button", { name: "Fill all blanks" }).getAttribute("aria-busy")).toBe("true");
    expect(screen.getByText(/missing character details/)).toBeTruthy();
  });

  it("reviews before accepting, keeps autosave active, and acknowledges acceptance without a persistent panel or undo button", async () => {
    seedReview({ pending: [proposal()], undo: null });
    await openEditor();
    expect((screen.getByLabelText("Bio") as HTMLTextAreaElement).value).toBe("Original biography");
    // Ordinary edits still autosave while a proposal waits.
    const name = screen.getByLabelText("Name");
    fireEvent.change(name, { target: { value: "Iris Vale" } });
    fireEvent.blur(name);
    await waitFor(() => expect(mocks.update).toHaveBeenCalledWith("iris", expect.objectContaining({ name: "Iris Vale" })));
    await screen.findByText("All changes saved");
    fireEvent.click(screen.getByRole("button", { name: "Review Profile rewrite" }));
    fireEvent.click(screen.getByRole("button", { name: "Review later" }));
    expect((screen.getByLabelText("Bio") as HTMLTextAreaElement).value).toBe("Original biography");
    fireEvent.click(screen.getByRole("button", { name: "Review Profile rewrite" }));
    fireEvent.click(screen.getByRole("button", { name: "Accept selected" }));
    await waitFor(() => expect((screen.getByLabelText("Bio") as HTMLTextAreaElement).value).toBe("Suggested biography"));
    expect(screen.queryByRole("region", { name: "Character suggestions" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Undo last accepted changes" })).toBeNull();
    expect(screen.getByText("Changes accepted").closest('[role="status"]')).toBeTruthy();
    fireEvent.blur(screen.getByLabelText("Bio"));
    await waitFor(() => expect(mocks.update).toHaveBeenLastCalledWith("iris", expect.objectContaining({ name: "Iris Vale", profile: expect.objectContaining({ bio: "Suggested biography" }) })));
    fireEvent.click(screen.getByRole("button", { name: "Dismiss" }));
    expect(screen.queryByText("Changes accepted")).toBeNull();
  });

  it("does not revive the accepted panel or undo UI from a stored receipt", async () => {
    seedReview({ pending: [], undo: { ...proposal(), undo: true } });
    await openEditor();
    await act(async () => { await Promise.resolve(); });
    expect(screen.queryByText("Changes accepted")).toBeNull();
    expect(screen.queryByRole("region", { name: "Character suggestions" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Undo last accepted changes" })).toBeNull();
  });

  it("keeps a refused durable acceptance reviewable without claiming success", async () => {
    seedReview({ pending: [{ ...proposal(), sourceRunId: "saved-run", proposalRevision: 1 }], undo: null });
    mocks.decide.mockResolvedValue(null);
    await openEditor();
    fireEvent.click(screen.getByRole("button", { name: "Review Profile rewrite" }));
    fireEvent.click(screen.getByRole("button", { name: "Accept selected" }));
    await screen.findByText("Review changed");
    expect(mocks.decide).toHaveBeenCalledWith(expect.objectContaining({ sourceRunId: "saved-run" }), "accept", {}, { expectedAuthoringRevision: 1 });
    expect(await screen.findByRole("dialog")).toBeTruthy();
    expect((screen.getByLabelText("Bio") as HTMLTextAreaElement).value).toBe("Original biography");
    expect(screen.queryByText("Changes accepted")).toBeNull();
  });
});
