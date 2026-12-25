// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { AccountMenu } from "./account-menu";

vi.mock("next/navigation", () => ({ useRouter: () => ({}) }));
const user = vi.hoisted(() => ({ name: "Player", role: "user" }));
vi.mock("@/components/auth/auth-client", () => ({
  signOut: vi.fn(),
  useSession: () => ({ data: { user }, isPending: false }),
}));

afterEach(() => {
  cleanup();
  user.role = "user";
});

it("opens the public Terms page from the account menu for a non-admin", () => {
  render(<AccountMenu />);
  fireEvent.click(screen.getByRole("button", { name: "Player" }));
  expect(screen.queryByRole("menuitem", { name: "Economic Sandbox" })).toBeNull();
  expect(screen.getByRole("menuitem", { name: "Terms of Service" }).getAttribute("href")).toBe("/terms");
});

it("links the admin account menu to the Economic Sandbox", () => {
  user.role = "admin";
  render(<AccountMenu />);
  fireEvent.click(screen.getByRole("button", { name: "Player" }));
  expect(screen.getByRole("menuitem", { name: "Economic Sandbox" }).getAttribute("href")).toBe("/admin/economic-sandbox");
});
