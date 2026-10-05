import { describe, expect, it } from "vitest";
import { z } from "zod";
import { promoteDraftRecovery, readDraft, writeDraft, type DraftStorage } from "./character-draft-storage";
import { characterAuthorRecoverySchema } from "./character-author-draft";

function memoryStorage(): DraftStorage {
  const rows = new Map<string, string>();
  return { getItem: (key) => rows.get(key) ?? null, setItem: (key, value) => { rows.set(key, value); }, removeItem: (key) => { rows.delete(key); } };
}

describe("character browser draft persistence", () => {
  it("consumes the exact recovery copy only after shared promotion succeeds", () => {
    const storage = memoryStorage();
    storage.setItem("shared", "old");
    storage.setItem("copy", "selected");
    expect(promoteDraftRecovery(storage, "shared", "old", "copy", "selected")).toEqual({ status: "saved", consumed: true });
    expect(storage.getItem("shared")).toBe("selected");
    expect(storage.getItem("copy")).toBeNull();
  });

  it("retains recovery on a shared conflict and preserves a reused copy key", () => {
    const storage = memoryStorage();
    storage.setItem("shared", "newer");
    storage.setItem("copy", "selected");
    expect(promoteDraftRecovery(storage, "shared", "old", "copy", "selected")).toEqual({ status: "conflict", consumed: false });
    expect(storage.getItem("copy")).toBe("selected");
    storage.setItem("copy", "displaced local edits");
    expect(promoteDraftRecovery(storage, "shared", "newer", "copy", "selected")).toEqual({ status: "saved", consumed: false });
    expect(storage.getItem("copy")).toBe("displaced local edits");
  });

  it.each(["replace", "clear"] as const)("a stale %s never destroys a newer draft", (operation) => {
    const storage = memoryStorage();
    writeDraft(storage, "account-one", null, "first");
    writeDraft(storage, "account-one", "first", "newer");
    expect(writeDraft(storage, "account-one", "first", operation === "clear" ? null : "late-response")).toBe("conflict");
    expect(storage.getItem("account-one")).toBe("newer");
  });

  it("clears only the version saved and keeps other account keys", () => {
    const storage = memoryStorage();
    writeDraft(storage, "account-one", null, "first");
    writeDraft(storage, "account-two", null, "other");
    expect(writeDraft(storage, "account-one", "first", null)).toBe("saved");
    expect(storage.getItem("account-one")).toBeNull();
    expect(storage.getItem("account-two")).toBe("other");
  });

  it("degrades corrupt data and unavailable storage without removing the stored copy", () => {
    expect(readDraft("not json", z.string())).toBeNull();
    expect(readDraft('{"revision":"one","data":false}', z.string())).toBeNull();
    const unavailable = { getItem: () => { throw new Error("unavailable"); }, setItem: () => undefined, removeItem: () => undefined };
    expect(writeDraft(unavailable, "draft", null, "new")).toBe("unavailable");
  });

  it("reads a recovery record containing an unfinished Daily rhythm row", () => {
    const raw = JSON.stringify({
      revision: "partial-rhythm",
      data: {
        base: { draft: { name: "Iris", profile: { schedule: [] }, tags: [], suggestedItems: [] }, chatModel: "" },
        authored: { draft: { name: "Iris", profile: { schedule: [{ startMinute: 540, endMinute: 1020, activity: "", locationName: "Dockside Café", days: [1], kind: "work", outfitPresetId: "work-look" }] }, tags: [], suggestedItems: [] }, chatModel: "" },
        serverUpdatedAt: "2026-10-05T12:00:00.000Z",
      },
    });
    const record = readDraft(raw, characterAuthorRecoverySchema);
    expect(record?.data?.authored.draft.profile.schedule).toEqual([{ startMinute: 540, endMinute: 1020, activity: "", locationName: "Dockside Café", days: [1], kind: "work", outfitPresetId: "work-look" }]);
  });
});
