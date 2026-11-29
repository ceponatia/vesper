// @vitest-environment jsdom
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { emptyCharacterPortraitAcceptance } from "@/contracts";
import { charactersApi, imageProfilesApi } from "@/lib/client/api";
import { PortraitStudio, type PortraitStudioProps } from "./portrait-studio";

vi.mock("./reference-views-panel", () => ({ ReferenceViewsPanel: vi.fn(() => null) }));

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

it("warns only for an empty default outfit and leaves Generate available", async () => {
  vi.spyOn(charactersApi, "portraits").mockResolvedValue({
    ok: true, data: { portraits: [], rendering: false, replay: {} },
  });
  vi.spyOn(imageProfilesApi, "list").mockResolvedValue({ ok: true, data: [] });
  const props: PortraitStudioProps = {
    characterId: "char-1",
    referencePlanKey: "plan-1",
    name: "Maya",
    outfits: [],
    avatarImageId: null,
    acceptance: emptyCharacterPortraitAcceptance(),
    onAvatarChanged: vi.fn(),
    prepareGeneration: vi.fn().mockResolvedValue(null),
  };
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
