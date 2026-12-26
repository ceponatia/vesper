// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { EconomicSandboxPage } from "./economic-sandbox-page";

const session = vi.hoisted(() => ({ user: { id: "tester", role: "admin" } }));
vi.mock("@/components/auth/auth-client", () => ({ useSession: () => ({ data: session }) }));
vi.mock("@/components/shell/app-shell", () => {
  function PageContainer({ children }: { children: React.ReactNode }) {
    return children;
  }
  return { PageContainer };
});

afterEach(() => {
  cleanup();
  session.user.role = "admin";
});

it("does not mount the sandbox for a direct non-admin visit", () => {
  session.user.role = "user";
  render(<EconomicSandboxPage />);
  expect(screen.queryByRole("button", { name: "Advance" })).toBeNull();
  expect(screen.getByText("Not found.")).toBeTruthy();
});

it("compares a port closure with an unchanged run and restores the saved experiment", () => {
  render(<EconomicSandboxPage />);
  const click = (name: string) => fireEvent.click(screen.getByRole("button", { name }));
  click("Apply in Rouen");
  click("Advance");
  expect(screen.getByText("Day 7")).toBeTruthy();
  expect(screen.getByText(/Port closed · 23 d left/)).toBeTruthy();
  click("Countries");
  click("Find a market");
  const finder = within(screen.getByRole("dialog"));
  fireEvent.change(finder.getByRole("searchbox"), { target: { value: "Brazil" } });
  expect(finder.getByRole("button", { name: /São Paulo/ })).toBeTruthy();
  fireEvent.click(finder.getByRole("button", { name: /Recife/ }));
  const panel = within(screen.getByRole("complementary", { name: "Selected market" }));
  expect(panel.getByRole("heading", { name: "Recife" })).toBeTruthy();
  expect(panel.getByText(/Buyers share the shortfall/)).toBeTruthy();
  expect(panel.getByText(/^\+\$/)).toBeTruthy();
  click("Set baseline");
  click("Advance");
  click("Restore");
  fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: "Restore" }));
  expect(screen.getByText("Day 7")).toBeTruthy();
  expect(panel.getByText("$0.00")).toBeTruthy();
  click("Reset");
  fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: "Reset" }));
  expect(screen.getByText("Day 0")).toBeTruthy();
  expect(screen.queryByText(/Port closed/)).toBeNull();
});

it("finds a US state, applies an intervention there and leaves the other cities selectable", () => {
  render(<EconomicSandboxPage />);
  const atlas = within(screen.getByRole("region", { name: "Trade atlas" }));
  const panel = within(screen.getByRole("complementary", { name: "Selected market" }));
  fireEvent.click(atlas.getByRole("button", { name: "Regions" }));
  fireEvent.click(atlas.getByRole("button", { name: "Find a market" }));
  const finder = within(screen.getByRole("dialog"));
  fireEvent.change(finder.getByRole("searchbox"), { target: { value: "alaska" } });
  fireEvent.click(finder.getByRole("button", { name: /Anchorage/ }));
  expect(panel.getByRole("heading", { name: "Anchorage" })).toBeTruthy();
  fireEvent.click(panel.getByRole("button", { name: "Apply in Anchorage" }));
  expect(panel.getByText(/Mill closed · 30 d left/)).toBeTruthy();
  fireEvent.click(atlas.getByRole("button", { name: "Find a market" }));
  const directory = within(screen.getByRole("dialog"));
  fireEvent.change(directory.getByRole("searchbox"), { target: { value: "sao paulo" } });
  fireEvent.click(directory.getByRole("button", { name: /São Paulo/ }));
  expect(panel.getByRole("heading", { name: "São Paulo" })).toBeTruthy();
  expect(panel.queryByText(/Mill closed/)).toBeNull();
});
