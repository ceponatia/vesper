// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { emptyBodyReferenceSet, emptyCharacterPortraitAcceptance, referenceViewSummarySchema } from "@/contracts";
import { charactersApi, imageProfilesApi, ownedImagesApi, referenceViewsApi } from "@/lib/client/api";
import { imageRecordSchema, type ImageRecord } from "@/lib/client/api/images";
import { PortraitStudio, type PortraitStudioProps } from "./portrait-studio";

vi.mock("@/components/hooks/use-is-admin", () => ({ useIsAdmin: vi.fn(() => false) }));
vi.mock("./identity-reference-panel", () => ({ IdentityReferencePanel: vi.fn(() => null) }));

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

function studioFixture(portraits: ImageRecord[] = [], acceptedImageId: string | null = null): PortraitStudioProps {
  vi.spyOn(charactersApi, "portraits").mockResolvedValue({
    ok: true, data: { portraits, rendering: false, replay: {} },
  });
  vi.spyOn(imageProfilesApi, "list").mockResolvedValue({ ok: true, data: [] });
  vi.spyOn(referenceViewsApi, "get").mockResolvedValue({
    ok: true,
    data: {
      set: { acceptedImageId, building: false, views: [] },
      planned: 0,
      bodyReferences: { ...emptyBodyReferenceSet(), routes: { clothed: false, bare: false } },
    },
  });
  return {
    characterId: "char-1",
    referencePlanKey: "plan-1",
    name: "Maya",
    outfits: [],
    avatarImageId: acceptedImageId,
    acceptance: acceptedImageId
      ? { acceptedImageId, acceptedAt: "2026-11-28T00:00:00.000Z", isCurrent: true }
      : emptyCharacterPortraitAcceptance(),
    onAvatarChanged: vi.fn(),
    prepareGeneration: vi.fn().mockResolvedValue(null),
  };
}

it("warns only for an empty default outfit and leaves Generate available", async () => {
  const props = studioFixture();
  const warning = "No clothing is assigned. Some image models may block this portrait.";
  const everyday = { id: "everyday", name: "Everyday", items: [] };
  const formal = { id: "formal", name: "Formal", items: ["jacket-1"] };

  const view = render(<PortraitStudio {...props} />);
  await screen.findByText("No portrait profile is offered.");
  const generate = screen.getByRole<HTMLButtonElement>("button", { name: "Generate portrait" });
  expect(generate.disabled).toBe(false);
  expect(generate.getAttribute("aria-describedby")).toBe(screen.getByText(warning).id);

  view.rerender(<PortraitStudio {...props} outfits={[everyday, formal]} />);
  expect(screen.getByText(warning)).toBeTruthy();
  expect(generate.disabled).toBe(false);

  view.rerender(<PortraitStudio {...props} outfits={[{ ...everyday, items: ["shirt-1"] }, formal]} />);
  expect(screen.queryByText(warning)).toBeNull();
  expect(generate.hasAttribute("aria-describedby")).toBe(false);

  view.rerender(<PortraitStudio {...props} outfits={[everyday, formal]} />);
  expect(screen.getByText(warning)).toBeTruthy();
  expect(generate.disabled).toBe(false);
});

it("keeps history out of the page and preserves preview, recovery, and layered Escape behavior", async () => {
  const ready = imageRecordSchema.parse({ id: "past-ready", kind: "avatar", status: "ready" });
  const failed = imageRecordSchema.parse({ id: "past-failed", kind: "avatar", status: "failed", recoverable: true });
  const props = studioFixture([ready, failed], "accepted");
  const recover = vi.spyOn(ownedImagesApi, "recover").mockResolvedValue({
    ok: true, data: { image: { ...failed, status: "ready", recoverable: false } },
  });
  render(<PortraitStudio {...props} />);
  await screen.findByText("No portrait profile is offered.");

  expect(screen.getByRole("heading", { name: "Maya's portrait" })).toBeTruthy();
  expect(screen.queryByText(/Generate from the character's saved appearance/)).toBeNull();
  const actions = screen.getByRole("button", { name: "Portrait actions" });
  expect(actions.textContent).toBe("⋯");
  fireEvent.click(actions);
  expect(screen.getByRole("menuitem", { name: "Clear acceptance" })).toBeTruthy();
  fireEvent.keyDown(screen.getByRole("menuitem", { name: "Clear acceptance" }), { key: "Escape" });

  const history = screen.getByRole("button", { name: "History" });
  expect(screen.getByRole("button", { name: "Upload image" }).nextElementSibling).toBe(history);
  expect(screen.queryByRole("heading", { name: "Portrait history" })).toBeNull();
  history.focus();
  fireEvent.click(history);
  const dialog = screen.getByRole("dialog", { name: "Portrait history" });
  expect(document.activeElement).toBe(dialog);

  const preview = within(dialog).getByRole("button", { name: "Enlarge portrait" });
  preview.focus();
  fireEvent.click(preview);
  const lightbox = screen.getByRole("dialog", { name: "Maya" });
  expect(document.activeElement).toBe(lightbox);
  fireEvent.keyDown(lightbox, { key: "Escape" });
  expect(screen.queryByRole("dialog", { name: "Maya" })).toBeNull();
  expect(document.activeElement).toBe(preview);
  expect(within(dialog).getByRole("button", { name: "Promote" })).toBeTruthy();

  fireEvent.click(within(dialog).getByRole("button", { name: "Recover image" }));
  await waitFor(() => expect(recover).toHaveBeenCalledWith("past-failed"));
  fireEvent.keyDown(dialog, { key: "Escape" });
  expect(screen.queryByRole("dialog", { name: "Portrait history" })).toBeNull();
  expect(document.activeElement).toBe(history);
});

it("shows empty history and keeps optional body image controls behind a closed disclosure", async () => {
  render(<PortraitStudio {...studioFixture([], "accepted")} />);
  await screen.findByText("No portrait profile is offered.");

  const summary = screen.getByText("Body images").closest("summary");
  const disclosure = summary?.closest("details");
  if (!summary || !disclosure) throw new Error("expected a Body images disclosure");
  expect(disclosure.open).toBe(false);
  expect(screen.queryByText(/The front view builds first|Open an image for a closer look/)).toBeNull();
  fireEvent.click(summary);
  expect(disclosure.open).toBe(true);
  expect(within(disclosure).getAllByRole("button", { name: "Add body image" })).toHaveLength(2);
  expect(within(disclosure).queryByText(/any you add are stored but not sent/)).toBeNull();

  const history = screen.getByRole("button", { name: "History" });
  fireEvent.click(history);
  const dialog = screen.getByRole("dialog", { name: "Portrait history" });
  expect(within(dialog).getByText("No alternate portraits yet.")).toBeTruthy();
  fireEvent.click(within(dialog).getByRole("button", { name: "Close" }));
  expect(document.activeElement).toBe(history);
});

it("swipes from the portrait to body and angle references, but not into portrait history", async () => {
  const alternate = imageRecordSchema.parse({ id: "history-only", kind: "avatar", status: "ready" });
  const props = studioFixture([alternate], "accepted");
  vi.mocked(referenceViewsApi.get).mockResolvedValue({
    ok: true,
    data: {
      set: {
        acceptedImageId: "accepted", building: false, views: [
          referenceViewSummarySchema.parse({
            angle: "front_full", wardrobe: "clothed", imageId: "front-reference", state: "unreviewed",
            method: null, reviewedAt: null, failureCode: null, failureMessage: null, updatedAt: null, consumable: false,
          }),
        ],
      },
      planned: 0,
      bodyReferences: {
        ...emptyBodyReferenceSet(),
        images: [{ slot: 1, imageId: "body-reference", tag: "clothed", withheld: false, updatedAt: null }],
      },
    },
  });
  render(<PortraitStudio {...props} />);
  const opener = screen.getByRole("button", { name: "Enlarge candidate portrait" });
  await screen.findByRole("button", { name: "Review image" });
  opener.focus();
  fireEvent.click(opener);
  const lightbox = screen.getByRole("dialog", { name: "Maya" });
  const photo = () => within(lightbox).getByRole("img");
  const touches = (x: number) => {
    const touch = { identifier: 1, clientX: x, clientY: 100 };
    return { 0: touch, length: 1, item: () => touch };
  };
  // jsdom's TouchEvent constructor converts touches to sequences, which
  // drop the browser TouchList.item() method before React receives them.
  const dispatchTouch = (type: "touchstart" | "touchend", active: ReturnType<typeof touches> | readonly []) => {
    const event = new Event(type, { bubbles: true, cancelable: true });
    Object.defineProperties(event, {
      touches: { value: active },
      changedTouches: { value: touches(type === "touchstart" ? 150 : 50) },
    });
    fireEvent(photo(), event);
  };
  dispatchTouch("touchstart", touches(150));
  dispatchTouch("touchend", []);
  expect(photo().getAttribute("src")).toBe("/api/images/body-reference/file?preview=live");
  expect(within(lightbox).getByText("2 of 3")).toBeTruthy();
  fireEvent.keyDown(lightbox, { key: "ArrowRight" });
  expect(photo().getAttribute("src")).toBe("/api/images/front-reference/file?preview=live");
  expect(within(lightbox).queryByRole("button", { name: /approve|reject/i })).toBeNull();
  expect(within(lightbox).getByRole("button", { name: /Next/ }).getAttribute("aria-disabled")).toBe("true");
  fireEvent.keyDown(lightbox, { key: "Escape" });
  expect(document.activeElement).toBe(opener);

  fireEvent.click(screen.getByRole("button", { name: "History" }));
  const history = screen.getByRole("dialog", { name: "Portrait history" });
  fireEvent.click(within(history).getByRole("button", { name: "Enlarge portrait" }));
  const historyViewer = screen.getByRole("dialog", { name: "Maya" });
  expect(within(historyViewer).getByRole("img").getAttribute("src")).toBe("/api/images/history-only/file?preview=live");
  expect(within(historyViewer).queryByRole("navigation")).toBeNull();
});
