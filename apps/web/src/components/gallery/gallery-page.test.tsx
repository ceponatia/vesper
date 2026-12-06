// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { charactersApi, galleryApi } from "@/lib/client/api";
import { galleryImageSchema } from "@/lib/client/api/images";
import { GalleryPage } from "./gallery-page";

vi.mock("@/components/hooks/use-is-admin", () => ({ useIsAdmin: vi.fn(() => false) }));

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

it("continues across pages with no matching favorites, without widening the gallery view", async () => {
  const page = vi.spyOn(galleryApi, "list")
    .mockResolvedValueOnce({ ok: true, data: {
      images: [galleryImageSchema.parse({ id: "starting-photo", favorite: true })],
      nextCursor: "empty-for-filter",
    } })
    .mockResolvedValueOnce({ ok: true, data: {
      images: [galleryImageSchema.parse({ id: "not-favorite", favorite: false })],
      nextCursor: "another-page",
    } })
    .mockResolvedValueOnce({ ok: true, data: {
      images: [galleryImageSchema.parse({ id: "next-favorite", favorite: true })],
      nextCursor: null,
    } });
  vi.spyOn(charactersApi, "list").mockResolvedValue({ ok: true, data: [] });

  render(<GalleryPage />);
  const opener = await screen.findByRole("button", { name: "Enlarge image" });
  fireEvent.click(screen.getByRole("button", { name: /Favorites/ }));
  opener.focus();
  fireEvent.click(opener);

  const lightbox = screen.getByRole("dialog", { name: "Gallery image" });
  fireEvent.keyDown(lightbox, { key: "ArrowRight" });
  await waitFor(() => expect(within(lightbox).getByRole("img").getAttribute("src")).toBe("/api/images/next-favorite/file?preview=live"));
  expect(page.mock.calls.map(([query]) => query)).toEqual([
    { tab: "scenes" }, { tab: "scenes", cursor: "empty-for-filter" }, { tab: "scenes", cursor: "another-page" },
  ]);
  expect(within(lightbox).getByText("2 of 2")).toBeTruthy();
  expect(within(lightbox).getByRole("button", { name: /Next/ }).getAttribute("aria-disabled")).toBe("true");
  fireEvent.keyDown(lightbox, { key: "ArrowLeft" });
  expect(within(lightbox).getByRole("img").getAttribute("src")).toBe("/api/images/starting-photo/file?preview=live");

  fireEvent.keyDown(lightbox, { key: "Escape" });
  expect(screen.queryByRole("dialog", { name: "Gallery image" })).toBeNull();
  expect(document.activeElement).toBe(opener);
});
