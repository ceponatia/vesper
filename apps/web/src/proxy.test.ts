import { NextRequest } from "next/server";
import { describe, expect, it } from "vitest";
import { proxy } from "./proxy";

describe("logged-out page gate", () => {
  const request = (path: string) => new NextRequest(new URL(path, "https://vesper.example"));

  it("allows a direct request for the public Terms page without a session", () => {
    const response = proxy(request("/terms"));
    expect(response.headers.get("x-middleware-next")).toBe("1");
    expect(response.headers.has("location")).toBe(false);
  });

  it.each(["/settings", "/terms-preview", "/terms/private"])("keeps %s behind sign-in", (path) => {
    const response = proxy(request(path));
    expect(response.headers.get("location")).toBe("https://vesper.example/sign-in");
  });
});
