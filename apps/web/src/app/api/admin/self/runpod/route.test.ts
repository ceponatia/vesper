import { afterEach, describe, expect, it, vi } from "vitest";
import { apiRequest, expectApiError, routeCtx, withAuthUser } from "@/server/test-support";

const authState = vi.hoisted(() => ({
  user: { id: "runpod-admin", email: "admin@example.test", name: "Admin", role: "admin" as const },
}));
vi.mock("@/server/auth", async () => (await import("@/server/test-support")).routeAuthModule(authState));

import { POST } from "./route";

const makeStart = (confirmSpend: boolean, limits: Record<string, unknown> = {}) => apiRequest("/api/admin/self/runpod", {
  body: { action: "start", profile: "video", idleMinutes: 15, maxMinutes: 60, confirmSpend, ...limits },
});

afterEach(() => { vi.unstubAllEnvs(); });

describe("Runpod launch authorization", () => {
  it("requires both admin role and the designated operator", async () => {
    vi.stubEnv("VESPER_RUNPOD_OWNER_ID", authState.user.id);
    await withAuthUser(authState, { role: "user" }, async () => {
      await expectApiError(await POST(makeStart(true), routeCtx()), 404, "not_found");
    });
    await withAuthUser(authState, { id: "another-admin" }, async () => {
      await expectApiError(await POST(makeStart(true), routeCtx()), 404, "not_found");
    });
  });

  it("will not accept an unconfirmed spend even from the operator", async () => {
    vi.stubEnv("VESPER_RUNPOD_OWNER_ID", authState.user.id);
    await expectApiError(await POST(makeStart(false), routeCtx()), 400, "invalid_body");
    await expectApiError(await POST(makeStart(true, { idleMinutes: null, maxMinutes: undefined }), routeCtx()), 400, "invalid_body");
    await expectApiError(await POST(makeStart(true, { idleMinutes: null, maxMinutes: 0 }), routeCtx()), 400, "invalid_body");
    vi.stubEnv("VESPER_RUNPOD_ENABLED", "false");
    const response = await POST(makeStart(true), routeCtx());
    expect(await response.json()).toMatchObject({ phase: "disabled" });
  });
});
