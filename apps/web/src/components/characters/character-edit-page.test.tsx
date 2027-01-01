// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { characterDetailSchema, type ApiResult, type CharacterDetail, type CharacterSaveResult } from "@/lib/client/api";
import { characterEditorTabs, characterSheetScopes } from "@/lib/character-scopes";
import { ToastProvider } from "@/components/ui/toast";
import type { CharacterGeneration } from "./character-generation-record";
import type { CharacterProposal, CharacterReviewState } from "@/lib/character-proposals";

const mocks = vi.hoisted(() => ({
  get: vi.fn(), update: vi.fn(), publish: vi.fn(), start: vi.fn(), decide: vi.fn(),
  refresh: vi.fn(), retry: vi.fn(), dismiss: vi.fn(),
  active: null as CharacterGeneration | null,
}));

vi.mock("next/navigation", () => ({ useRouter: () => ({ push: vi.fn() }) }));
vi.mock("@/components/auth/auth-client", () => ({ useSession: () => ({ data: { user: { id: "owner" } } }) }));
vi.mock("@/lib/client/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/client/api")>();
  return {
    ...actual,
    charactersApi: { ...actual.charactersApi, get: mocks.get, update: mocks.update, publish: mocks.publish },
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
  await waitFor(() => expect((screen.getByRole("button", { name: /^Forge$/ }) as HTMLButtonElement).disabled).toBe(false));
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
  mocks.publish.mockResolvedValue({ ok: true, data: null });
  mocks.update.mockImplementation(async (_id: string, patch: Partial<CharacterDetail>) => {
    saved = characterDetailSchema.parse({ ...saved, ...patch, authoringRevision: saved.authoringRevision + 1 });
    return { ok: true, data: { character: saved, diagnostics: [], materializedSuggestions: [] } };
  });
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("character editor controls", () => {
  it("opens the icon-only menu by keyboard, restores focus, and keeps the adjacent bell usable", async () => {
    await openEditor();
    const trigger = screen.getByRole("button", { name: "Character actions" });
    expect(trigger.textContent).toBe("⋯");
    trigger.focus();
    fireEvent.keyDown(trigger, { key: "ArrowDown" });
    const menu = screen.getByRole("menu", { name: "Character actions" });
    const brief = within(menu).getByRole("menuitem", { name: "View original brief" });
    expect(document.activeElement).toBe(brief);
    expect(within(menu).getByRole("menuitem", { name: "Duplicate" })).toBeTruthy();
    expect(within(menu).getByRole("menuitem", { name: "Delete character" })).toBeTruthy();
    expect(within(menu).queryByRole("menuitem", { name: /publish|public/i })).toBeNull();
    expect(mocks.publish).not.toHaveBeenCalled();
    expect(mocks.update).not.toHaveBeenCalled();
    expect(mocks.start).not.toHaveBeenCalled();
    fireEvent.keyDown(brief, { key: "Escape" });
    expect(screen.queryByRole("menu")).toBeNull();
    expect(document.activeElement).toBe(trigger);

    const bell = screen.getByRole("button", { name: "Character notifications" });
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
    expect(screen.queryByRole("button", { name: "Regenerate character suggestions" })).toBeNull();
    expect(mocks.start).not.toHaveBeenCalled();
    expect(mocks.update).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Close" }));
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(document.activeElement).toBe(trigger);
  });

  it("opens the creation-brief modal from the Forge link for a new character", async () => {
    saved = { ...saved, profile: { ...saved.profile, creationBrief: "" } };
    window.history.replaceState(null, "", "/characters/iris?forge=1");
    await openEditor();
    const dialog = await screen.findByRole("dialog", { name: "Forge" });
    expect((within(dialog).getByLabelText("Creation brief") as HTMLTextAreaElement).value).toBe("");
    expect((within(dialog).getByRole("button", { name: "Submit" }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(within(dialog).getByRole("button", { name: "Submit" }));
    expect(mocks.start).not.toHaveBeenCalled();
    expect(mocks.publish).not.toHaveBeenCalled();
    fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
    expect(screen.queryByLabelText("Creation brief")).toBeNull();
  });

  it("submits an explicit new brief for the full Forge and never publishes", async () => {
    await openEditor();
    expect(screen.queryByLabelText("Creation brief")).toBeNull();
    const forge = screen.getByRole("button", { name: /^Forge$/ });
    fireEvent.click(forge);
    let dialog = screen.getByRole("dialog", { name: "Forge" });
    fireEvent.change(within(dialog).getByLabelText("Creation brief"), { target: { value: "Discard this brief" } });
    fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
    expect(screen.queryByRole("dialog", { name: "Forge" })).toBeNull();
    expect(document.activeElement).toBe(forge);
    expect(mocks.start).not.toHaveBeenCalled();
    expect(mocks.update).not.toHaveBeenCalled();

    fireEvent.click(forge);
    dialog = screen.getByRole("dialog", { name: "Forge" });
    const brief = within(dialog).getByLabelText("Creation brief") as HTMLTextAreaElement;
    expect(brief.value).toBe("A harbor-master with dry humor.");
    fireEvent.change(brief, { target: { value: "  A new harbor-master  " } });
    fireEvent.click(within(dialog).getByRole("button", { name: "Submit" }));
    await waitFor(() => expect(mocks.start).toHaveBeenCalledWith(expect.objectContaining({
      operation: "create",
      scope: null,
      creationStart: expect.objectContaining({ prompt: "A new harbor-master", useSubmittedBrief: true }),
    })));
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Forge" })).toBeNull());
    expect(mocks.publish).not.toHaveBeenCalled();
    expect(mocks.update).not.toHaveBeenCalled();
  });

  it.each(["private", "public"] as const)("publishes the saved revision without changing %s visibility", async (visibility) => {
    saved = { ...saved, visibility };
    await openEditor();
    const button = screen.getByRole("button", { name: /^Publish$/ });
    expect(screen.getByRole("button", { name: /^Save$/ }).nextElementSibling).toBe(button);
    fireEvent.click(button);
    await waitFor(() => expect(mocks.publish).toHaveBeenCalledWith("iris", 1));
    expect(mocks.publish).toHaveBeenCalledTimes(1);
    expect(mocks.update).not.toHaveBeenCalled();
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(await screen.findByText("Character published")).toBeTruthy();
  });

  it("does not publish on a manual save, then publishes only the successfully saved revision", async () => {
    await openEditor();
    const name = screen.getByLabelText("Name");
    fireEvent.change(name, { target: { value: "Iris Vale" } });
    fireEvent.click(screen.getByRole("button", { name: /^Save$/ }));
    await screen.findByText("All changes saved");
    expect(mocks.publish).not.toHaveBeenCalled();

    fireEvent.change(name, { target: { value: "Iris Vale II" } });
    fireEvent.click(screen.getByRole("button", { name: /^Publish$/ }));
    await waitFor(() => expect(mocks.publish).toHaveBeenCalledWith("iris", 3));
    expect(mocks.publish).toHaveBeenCalledTimes(1);
    expect(mocks.update).toHaveBeenLastCalledWith("iris", expect.objectContaining({ name: "Iris Vale II", expectedAuthoringRevision: 2 }));
  });

  it("does not publish when the latest save is refused", async () => {
    await openEditor();
    mocks.update.mockResolvedValueOnce({ ok: false, error: { status: 500, code: "save_failed", message: "Try again" } });
    fireEvent.change(screen.getByLabelText("Name"), { target: { value: "Iris Vale" } });
    fireEvent.click(screen.getByRole("button", { name: /^Publish$/ }));
    await screen.findByText("Save failed");
    expect(mocks.publish).not.toHaveBeenCalled();
  });

  it("shows Schedule immediately before Portrait Studio and only shows its fields on Schedule", async () => {
    await openEditor();
    const sections = screen.getByLabelText("Character section") as HTMLSelectElement;
    const tabs = Array.from(sections.options).map((option) => option.value);
    expect(tabs[tabs.indexOf("portrait") - 1]).toBe("schedule");
    expect(screen.queryByText("Daily rhythm")).toBeNull();
    expect(screen.queryByRole("button", { name: "+ Add row" })).toBeNull();

    fireEvent.change(sections, { target: { value: "schedule" } });
    fireEvent.click(screen.getByRole("button", { name: "+ Add row" }));
    expect(screen.getByLabelText("From")).toBeTruthy();
    expect(screen.getByLabelText("Until")).toBeTruthy();
    expect(screen.queryByText("Complete this row to save the rhythm.")).toBeNull();
  });

  it.each(characterEditorTabs)("keeps full Forge on %s and offers section tools only for supported scopes", async (tab) => {
    await openEditor();
    fireEvent.change(screen.getByLabelText("Character section"), { target: { value: tab } });
    const forge = within(screen.getByRole("group", { name: "Forge tools" }));
    expect(forge.getByRole("button", { name: /^Forge$/ })).toBeTruthy();
    expect(forge.queryByRole("button", { name: "Fill all blanks" })).toBeNull();
    const isSection = characterSheetScopes.some((scope) => scope === tab);
    if (isSection) {
      fireEvent.click(forge.getByRole("button", { name: "Fill in blanks" }));
      await waitFor(() => expect(mocks.start).toHaveBeenLastCalledWith(expect.objectContaining({ operation: "fill", scope: tab })));
      await waitFor(() => expect((forge.getByRole("button", { name: "Rewrite section" }) as HTMLButtonElement).disabled).toBe(false));
      fireEvent.click(forge.getByRole("button", { name: "Rewrite section" }));
      await waitFor(() => expect(mocks.start).toHaveBeenLastCalledWith(expect.objectContaining({ operation: "redraft", scope: tab })));
    } else {
      expect(forge.queryByRole("button", { name: "Fill in blanks" })).toBeNull();
      expect(forge.queryByRole("button", { name: "Rewrite section" })).toBeNull();
    }
    expect(mocks.publish).not.toHaveBeenCalled();
  });

  it("retains progress and disables Forge actions while a full Forge is active", async () => {
    await openEditor();
    mocks.active = {
      id: "full-forge",
      ownerId: "owner",
      target: { kind: "character", id: "iris" },
      operation: "create",
      scope: null,
      label: "forged character",
      base: { name: saved.name, tags: saved.tags, profile: saved.profile, suggestedItems: [] },
      creationStart: null,
      source: { authoringRevision: saved.authoringRevision, imageId: null },
      status: "pending",
      result: null,
      error: null,
      retryOf: null,
      rootRunId: "full-forge",
      persisted: true,
      proposal: { revision: 1, status: "unresolved", choices: {}, appliedDraft: null, undo: null },
      createdAt: "2026-11-23T12:00:00.000Z",
      startedAt: saved.updatedAt,
      finishedAt: null,
    };
    fireEvent.change(screen.getByLabelText("Character section"), { target: { value: "personality" } });
    const controls = within(screen.getByRole("group", { name: "Forge tools" })).getAllByRole("button");
    expect(controls.every((button) => (button as HTMLButtonElement).disabled)).toBe(true);
    expect(screen.getByRole("button", { name: /^Forge$/ }).getAttribute("aria-busy")).toBe("true");
    expect(screen.getByText(/Generating forged character/)).toBeTruthy();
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

describe("character autosave acknowledgments (D-430)", () => {
  const advance = async (ms: number) => {
    await act(async () => { await vi.advanceTimersByTimeAsync(ms); });
  };

  it("settles the first Voice notes edit after server field reordering and autosaves the next Profile edit", async () => {
    await openEditor();
    vi.useFakeTimers();

    fireEvent.click(screen.getByRole("tab", { name: /^Voice & manner(?:\s*\d+)?$/ }));
    const voice = screen.getByRole<HTMLTextAreaElement>("textbox", { name: "Voice notes" });
    fireEvent.change(voice, { target: { value: "Quiet and direct" } });
    expect(screen.getByText("Unsaved changes")).toBeTruthy();
    await advance(1500);

    expect(mocks.update).toHaveBeenCalledOnce();
    const submitted = mocks.update.mock.calls[0]?.[1] as { profile: CharacterDetail["profile"] } | undefined;
    expect(submitted?.profile.voice).toBe("Quiet and direct");
    expect(saved.profile.voice).toBe(submitted?.profile.voice);
    // The first optional Voice field is appended by the form but restored in
    // schema order by the server response. Values are equal; raw JSON is not.
    expect(saved.profile).toEqual(submitted?.profile);
    expect(JSON.stringify(saved.profile)).not.toBe(JSON.stringify(submitted?.profile));
    expect(screen.getByText("All changes saved")).toBeTruthy();

    for (let interval = 0; interval < 3; interval++) await advance(1500);
    expect(mocks.update).toHaveBeenCalledOnce();

    fireEvent.click(screen.getByRole("tab", { name: /^Profile(?:\s*\d+)?$/ }));
    fireEvent.change(screen.getByRole("textbox", { name: "Bio" }), { target: { value: "Keeps the harbor charts" } });
    await advance(1500);
    expect(mocks.update).toHaveBeenCalledTimes(2);
    expect(saved.profile).toMatchObject({ bio: "Keeps the harbor charts", voice: "Quiet and direct" });
    expect(screen.getByText("All changes saved")).toBeTruthy();
    await advance(4500);
    expect(mocks.update).toHaveBeenCalledTimes(2);
  });

  it("keeps a newer edit dirty across an older acknowledgment and a failed follow-up", async () => {
    await openEditor();
    vi.useFakeTimers();
    let finishVoiceSave: ((value: ApiResult<CharacterSaveResult>) => void) | undefined;
    mocks.update.mockImplementationOnce(() => new Promise<ApiResult<CharacterSaveResult>>((resolve) => {
      finishVoiceSave = resolve;
    })).mockResolvedValueOnce({ ok: false, error: { status: 503, code: "unavailable", message: "Offline" } });

    fireEvent.click(screen.getByRole("tab", { name: /^Voice & manner(?:\s*\d+)?$/ }));
    fireEvent.change(screen.getByRole("textbox", { name: "Voice notes" }), { target: { value: "Clipped sentences" } });
    await advance(1500);
    expect(mocks.update).toHaveBeenCalledOnce();
    expect(screen.getByText("Saving…")).toBeTruthy();

    fireEvent.click(screen.getByRole("tab", { name: /^Profile(?:\s*\d+)?$/ }));
    const bio = screen.getByRole<HTMLTextAreaElement>("textbox", { name: "Bio" });
    fireEvent.change(bio, { target: { value: "An edit made while Voice was saving" } });
    const finish = finishVoiceSave;
    if (!finish) throw new Error("expected Voice autosave in flight");
    await act(async () => {
      saved = characterDetailSchema.parse({ ...saved, profile: { ...saved.profile, voice: "Clipped sentences" }, authoringRevision: 2 });
      finish({ ok: true, data: { character: saved, diagnostics: [], materializedSuggestions: [] } });
    });
    expect(bio.value).toBe("An edit made while Voice was saving");
    expect(screen.getByText("Unsaved changes")).toBeTruthy();

    await advance(1500);
    expect(mocks.update).toHaveBeenCalledTimes(2);
    expect(mocks.update.mock.calls[1]?.[1]).toMatchObject({
      expectedAuthoringRevision: 2, profile: { bio: bio.value, voice: "Clipped sentences" },
    });
    expect(screen.getByText("Unsaved changes")).toBeTruthy();
    expect(screen.queryByText("All changes saved")).toBeNull();

    await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Save" })); });
    expect(mocks.update).toHaveBeenCalledTimes(3);
    expect(saved.profile).toMatchObject({ bio: bio.value, voice: "Clipped sentences" });
    expect(screen.getByText("All changes saved")).toBeTruthy();
    await advance(4500);
    expect(mocks.update).toHaveBeenCalledTimes(3);
  });
});
