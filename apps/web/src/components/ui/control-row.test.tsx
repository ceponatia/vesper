// @vitest-environment jsdom
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, expect, it } from "vitest";
import { ControlCell, ControlRow } from "./control-row";
import { Field } from "./field";

afterEach(cleanup);

it("keeps controls in reading order and omits helper markup when no note is present", () => {
  render(<ControlRow>
    <ControlCell><button type="button">Draft</button></ControlCell>
    <ControlCell><button type="button">Publish</button></ControlCell>
  </ControlRow>);
  expect(screen.getAllByRole("button").map((button) => button.textContent)).toEqual(["Draft", "Publish"]);
  expect(document.querySelector("[data-control-note]")).toBeNull();
});

it("links changing helper and error copy to the right control, not its neighboring action", () => {
  const row = (error?: string) => (
    <ControlRow>
      <Field label="Want" hint="Optional guidance" error={error}>
        {(id, help) => <input id={id} {...help} />}
      </Field>
      <ControlCell note={<p>Publishing makes a copy available to other players.</p>}>
        {(descriptionId) => <button type="button" aria-describedby={descriptionId}>Publish</button>}
      </ControlCell>
    </ControlRow>
  );
  const { rerender } = render(row());
  expect(screen.getByRole("textbox", { name: "Want", description: "Optional guidance" })).toBeTruthy();
  expect(screen.getByRole("button", {
    name: "Publish", description: "Publishing makes a copy available to other players.",
  })).toBeTruthy();

  rerender(row("Enter what the character wants. A blank desire won't be saved."));
  expect(screen.getByRole("textbox", {
    name: "Want", description: "Enter what the character wants. A blank desire won't be saved.",
  }).getAttribute("aria-invalid")).toBe("true");
  expect(screen.getByRole("alert").textContent).toContain("A blank desire");
  expect(screen.queryByText("Optional guidance")).toBeNull();
});
