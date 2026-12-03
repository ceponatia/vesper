// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { SignInForm } from "./sign-in-form";

const emailSignIn = vi.hoisted(() => vi.fn());

vi.mock("./auth-client", () => ({ signIn: { email: emailSignIn }, signUp: {} }));
vi.mock("@/lib/client/api", () => ({
  apiGet: vi.fn().mockResolvedValue({ ok: true, data: { providers: [], magicLink: false } }),
}));
vi.mock("@/components/ui/toast", () => ({ useToast: () => ({ push: vi.fn() }) }));

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  emailSignIn.mockReset();
});

function submitCredentials() {
  render(<SignInForm />);
  fireEvent.change(screen.getByLabelText("Email"), { target: { value: "player@example.test" } });
  fireEvent.change(screen.getByLabelText("Password"), { target: { value: "mock-fixture-password" } });
  fireEvent.click(screen.getByRole("button", { name: "Sign in", exact: true }));
}

it("requests a fresh dashboard page after email sign-in succeeds", async () => {
  const replace = vi.fn();
  vi.stubGlobal("location", { replace });
  emailSignIn.mockResolvedValue({ error: null });
  submitCredentials();
  await waitFor(() => expect(replace).toHaveBeenCalledExactlyOnceWith("/"));
});

it("keeps the form and shows the error when credentials are rejected", async () => {
  const replace = vi.fn();
  vi.stubGlobal("location", { replace });
  emailSignIn.mockResolvedValue({ error: { message: "Invalid email or password" } });
  submitCredentials();
  expect(await screen.findByText("Invalid email or password")).toBeTruthy();
  expect(replace).not.toHaveBeenCalled();
});
