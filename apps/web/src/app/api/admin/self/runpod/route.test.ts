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

const videoId = "502c3134-df97-4756-82ef-f55c05f719f5";
const frames = { startFrame: { kind: "file", path: "start.png" }, endFrame: { kind: "file", path: "end.png" } };

function submitVideo(settings: Record<string, unknown>) {
  return apiRequest("/api/admin/self/runpod", {
    body: { action: "submit_video", id: videoId, settings: { recipe: "ltx-first-last-v1", prompt: "A sunlit room", seconds: 5,
      size: "portrait", media: frames, ...settings } },
  });
}

describe("Video Lab admission", () => {
  it.each([
    { media: { startFrame: frames.startFrame } },
    { media: { ...frames, referenceClip: frames.startFrame } },
    { recipe: "ltx-text-v1" }, { recipe: "retired-v1" }, { seed: 2 ** 48 }, { seconds: 7 },
    { size: "1920x1080" }, { graph: {} },
  ])("rejects unsupported recipe settings before accessing the worker (%j)", async (settings) => {
    vi.stubEnv("VESPER_RUNPOD_OWNER_ID", authState.user.id);
    vi.stubEnv("VESPER_RUNPOD_ENABLED", "false");
    await expectApiError(await POST(submitVideo(settings), routeCtx()), 400, "invalid_body");
  });

  it("accepts only the designated operator and never starts a GPU on submit", async () => {
    vi.stubEnv("VESPER_RUNPOD_OWNER_ID", authState.user.id);
    vi.stubEnv("VESPER_RUNPOD_ENABLED", "false");
    await withAuthUser(authState, { id: "another-admin" }, async () => {
      await expectApiError(await POST(submitVideo({}), routeCtx()), 404, "not_found");
    });
    await expectApiError(await POST(submitVideo({}), routeCtx()), 409, "disabled");
  });
});
