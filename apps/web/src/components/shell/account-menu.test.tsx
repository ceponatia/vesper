// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { AccountMenu } from "./account-menu";

vi.mock("next/navigation", () => ({ useRouter: () => ({}) }));
vi.mock("@/components/auth/auth-client", () => ({
  signOut: vi.fn(),
  useSession: () => ({ data: { user: { name: "Player" } }, isPending: false }),
}));
vi.mock("@/components/hooks/use-is-admin", () => ({ useIsAdmin: () => false }));

afterEach(cleanup);

it("opens the public Terms page from the account menu for a non-admin", () => {
  render(<AccountMenu />);
  fireEvent.click(screen.getByRole("button", { name: "Player" }));
  expect(screen.getByRole("menuitem", { name: "Terms of Service" }).getAttribute("href")).toBe("/terms");
});
