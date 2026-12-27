// @vitest-environment jsdom
import { useState, type ComponentProps } from "react";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { intimateProfileSchema, type IntimateProfile } from "@vesper/simulation-core/contracts/intimate";
import { afterEach, expect, it, vi } from "vitest";
import { IntimatePreferencesEditor } from "./intimate-preferences-editor";

type EditorProfile = ComponentProps<typeof IntimatePreferencesEditor>["profile"];

const adult = { age: "26", speciesId: "human" };
const interest: IntimateProfile = { interest: "foot-fetish" };

afterEach(cleanup);

function renderDraft(profile: EditorProfile) {
  const changes = vi.fn<(value: IntimateProfile | null) => void>();
  function Draft() {
    const [intimatePreference, setPreference] = useState(profile.intimatePreference);
    return <IntimatePreferencesEditor profile={{ ...profile, intimatePreference }} onChange={(value) => {
      changes(value);
      setPreference(value);
    }} />;
  }
  render(<Draft />);
  return changes;
}

function openDisclosure(title: string) {
  const summary = screen.getByText(title).closest("summary")!;
  fireEvent.click(summary);
  expect(summary.closest("details")?.open).toBe(true);
  return summary;
}

it("offers a labeled, focusable optional selection, with no implicit authoring", () => {
  const changes = renderDraft(adult);
  const select = screen.getByRole<HTMLSelectElement>("combobox", { name: "Intimate interest" });
  expect(select.value).toBe("");
  expect(screen.queryByText("Refine intimate preference")).toBeNull();
  expect(changes).not.toHaveBeenCalled();
  select.focus();
  expect(document.activeElement).toBe(select);

  fireEvent.change(select, { target: { value: interest.interest } });
  expect(changes).toHaveBeenLastCalledWith(interest);
  expect(screen.getByRole("combobox", {
    name: "Intimate interest",
    description: "Choosing Not set clears the interest, limits, and overrides. Consent is still needed in each scene.",
  })).toBe(select);

  const summary = openDisclosure("Refine intimate preference");
  summary.focus();
  expect(document.activeElement).toBe(summary);
  fireEvent.change(screen.getByRole("combobox", { name: "Disposition" }), { target: { value: "curious" } });
  expect(changes).toHaveBeenLastCalledWith({ ...interest, disposition: "curious" });

  fireEvent.change(select, { target: { value: "" } });
  expect(changes).toHaveBeenLastCalledWith(null);
  expect(screen.queryByText("Refine intimate preference")).toBeNull();
});

it("removes empty scopes and keeps narrower rules from undoing a broad refusal", () => {
  const changes = renderDraft({ ...adult, intimatePreference: interest });
  openDisclosure("Refine intimate preference");
  openDisclosure("Activity and role overrides");
  const scope = screen.getByRole("combobox", { name: "Override scope" });
  fireEvent.change(scope, { target: { value: "action.sniff_feet:recipient" } });
  expect(changes).not.toHaveBeenCalled();

  const scoped = within(screen.getByRole("group", { name: "Scoped preferences" }));
  const scopedRefusal = scoped.getByRole<HTMLSelectElement>("combobox", { name: "Hard refusal" });
  fireEvent.change(scopedRefusal, { target: { value: "false" } });
  expect(changes).toHaveBeenLastCalledWith({
    ...interest,
    overrides: [{ action: "action.sniff_feet", role: "recipient", boundary: false }],
  });

  const general = within(screen.getByRole("group", { name: "General preferences" }));
  fireEvent.change(general.getByRole("combobox", { name: "Hard refusal" }), { target: { value: "true" } });
  const saved = intimateProfileSchema.parse(changes.mock.lastCall?.[0]);
  expect(saved).toEqual({ ...interest, boundary: true });
  expect(scopedRefusal.disabled).toBe(true);
});

it("hides stored choices after eligibility is lost and supplies a missing-age hint", () => {
  const changes = vi.fn();
  const profile = { ...adult, intimatePreference: interest };
  const { rerender } = render(<IntimatePreferencesEditor profile={profile} onChange={changes} />);
  expect(screen.getByRole<HTMLSelectElement>("combobox", { name: "Intimate interest" }).value).toBe(interest.interest);

  rerender(<IntimatePreferencesEditor profile={{ ...profile, age: "17" }} onChange={changes} />);
  expect(screen.queryByRole("combobox")).toBeNull();
  expect(screen.queryByText("Foot fetish")).toBeNull();

  rerender(<IntimatePreferencesEditor profile={{ ...profile, age: undefined }} onChange={changes} />);
  expect(screen.queryByRole("combobox")).toBeNull();
  expect(screen.getByText(/enter an adult age in years/i)).toBeTruthy();
  expect(changes).not.toHaveBeenCalled();
});
