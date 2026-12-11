import { describe, expect, it, vi } from "vitest";
import { apiRequest, expectApiError, routeCtx, withAuthUser } from "@/server/test-support";
import { POST } from "./route";

const authState = vi.hoisted(() => ({
  user: { id: "legacy-admin", email: "admin@example.test", name: "Admin", role: "admin" as const },
}));
vi.mock("@/server/auth", async () => (await import("@/server/test-support")).routeAuthModule(authState));

describe("retired Runpod API", () => {
  it("cannot start a Runpod worker even if called by an admin", async () => {
    const req = apiRequest("/api/admin/self/runpod", { body: { action: "start", confirmSpend: true } });
    await expectApiError(await POST(req, routeCtx()), 410, "runpod_retired");
  });

  it("still hides the admin action from non-admins", async () => {
    await withAuthUser(authState, { role: "user" }, async () => {
      await expectApiError(await POST(apiRequest("/api/admin/self/runpod", { body: {} }), routeCtx()), 404, "not_found");
    });
  });
});
