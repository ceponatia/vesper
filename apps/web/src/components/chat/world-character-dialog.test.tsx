// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { emptyCharacterProfile } from "@/contracts/world/profile";
import type { WorldCharacterImportPreview } from "@/contracts/world/character-import";
import { WorldCharacterDialog } from "./world-character-dialog";

const api = vi.hoisted(() => ({ profile: vi.fn(), previewImport: vi.fn(), applyImport: vi.fn() }));
vi.mock("@/lib/client/api/world-characters", () => ({ worldCharactersApi: api }));

const members = [
  { characterId: "iris-in-world", name: "Iris" },
  { characterId: "cora-in-world", name: "Cora" },
];
const firstPreview = {
  status: "ready",
  actorId: "cora-in-world",
  characterName: "Cora",
  previewToken: "first-review",
  differences: [
    { field: "voice", label: "Voice", current: "Slow and deliberate", incoming: "Warm and direct" },
    { field: "bio", label: "Biography", current: "A bookseller", incoming: "A mapmaker" },
  ],
} satisfies WorldCharacterImportPreview;

beforeEach(() => {
  vi.resetAllMocks();
  api.profile.mockResolvedValue({
    ok: true, data: { name: "Cora’s copy", tags: [], profile: emptyCharacterProfile() },
  });
  api.previewImport.mockResolvedValue({ ok: true, data: firstPreview });
  api.applyImport.mockResolvedValue({ ok: true, data: { status: "applied" } });
});

afterEach(cleanup);

function renderDialog() {
  const onImported = vi.fn();
  render(<WorldCharacterDialog chatId="world-chat" members={members} initialActorId="cora-in-world" onClose={() => {}} onImported={onImported} />);
  return onImported;
}

async function previewVoice() {
  fireEvent.click(screen.getByRole("button", { name: "Import from Library" }));
  return screen.findByRole("checkbox", { name: "Voice" });
}

describe("World character import dialog", () => {
  it("reads the world copy and lets the player cancel or confirm a single field", async () => {
    const onImported = renderDialog();
    expect(await screen.findByText("Cora’s copy")).toBeDefined();
    expect(api.profile).toHaveBeenCalledWith("world-chat", "cora-in-world");
    expect(api.previewImport).not.toHaveBeenCalled();

    const voice = await previewVoice();
    expect(api.previewImport).toHaveBeenCalledWith("world-chat", "cora-in-world");
    expect(screen.getByText("Slow and deliberate")).toBeDefined();
    expect(screen.getByText("Warm and direct")).toBeDefined();
    expect(screen.getByRole("button", { name: "Apply selected changes" })).toHaveProperty("disabled", true);
    fireEvent.click(voice);
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(api.applyImport).not.toHaveBeenCalled();

    const reopenedVoice = await previewVoice();
    expect(reopenedVoice).toHaveProperty("checked", false);
    fireEvent.click(reopenedVoice);
    fireEvent.click(screen.getByRole("button", { name: "Apply selected changes" }));
    await screen.findByRole("dialog", { name: "World character profile" });

    expect(api.applyImport).toHaveBeenCalledExactlyOnceWith("world-chat", {
      actorId: "cora-in-world", previewToken: "first-review", fields: ["voice"], requestId: expect.any(String),
    });
    expect(onImported).toHaveBeenCalledTimes(1);
  });

  it("requires a new review after a stale preview", async () => {
    api.applyImport.mockResolvedValueOnce({
      ok: false, error: { status: 409, code: "world_import_stale", message: "The character changed." },
    });
    api.previewImport.mockResolvedValueOnce({ ok: true, data: firstPreview });
    api.previewImport.mockResolvedValue({
      ok: true,
      data: {
        ...firstPreview,
        previewToken: "fresh-review",
        differences: [{ field: "voice", label: "Voice", current: "Slow and deliberate", incoming: "Very reserved" }],
      },
    });
    renderDialog();
    fireEvent.click(await previewVoice());
    fireEvent.click(screen.getByRole("button", { name: "Apply selected changes" }));
    expect((await screen.findByRole("alert")).textContent).toBe("The character changed.");
    fireEvent.click(screen.getByRole("button", { name: "Review latest changes" }));
    expect(await screen.findByText("Very reserved")).toBeDefined();
    expect(screen.getByRole("checkbox", { name: "Voice" })).toHaveProperty("checked", false);
    expect(screen.getByRole("button", { name: "Apply selected changes" })).toHaveProperty("disabled", true);
    expect(api.applyImport).toHaveBeenCalledTimes(1);
  });

  it("reuses the same request after a lost confirmation response", async () => {
    api.applyImport.mockResolvedValueOnce({
      ok: false, error: { status: 0, code: "network_error", message: "Could not connect." },
    });
    api.applyImport.mockResolvedValueOnce({ ok: true, data: { status: "replayed" } });
    renderDialog();
    fireEvent.click(await previewVoice());
    fireEvent.click(screen.getByRole("button", { name: "Apply selected changes" }));
    await screen.findByRole("alert");
    fireEvent.click(screen.getByRole("button", { name: "Apply selected changes" }));
    await screen.findByRole("dialog", { name: "World character profile" });
    expect(api.applyImport.mock.calls[1]).toEqual(api.applyImport.mock.calls[0]);
  });
});
