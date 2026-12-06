import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { RunpodStart } from "@/contracts/images/runpod";
import { podCreateBody, provision, runpodConfig } from "./provider";

const session = { profile: "video", idleMinutes: null, maxMinutes: 120 } satisfies RunpodStart;
const createdAt = new Date("2026-12-05T00:00:00Z");

describe("Runpod model storage configuration", () => {
  beforeEach(() => {
    vi.stubEnv("VESPER_RUNPOD_ENABLED", "true");
    vi.stubEnv("VESPER_RUNPOD_API_KEY", "fake-control");
    vi.stubEnv("VESPER_RUNPOD_WORKER_SECRET", "fake-secret".repeat(4));
    vi.stubEnv("VESPER_RUNPOD_SESSION_IMAGE", `registry.test/worker@sha256:${"0".repeat(64)}`);
    vi.stubEnv("VESPER_RUNPOD_WATCHDOG_SECRET_NAME", "fake_watchdog");
    vi.stubEnv("VESPER_RUNPOD_CALLBACK_URL", "https://app.test/api/runpod-worker/complete");
    vi.stubEnv("VESPER_RUNPOD_VOLUME_ID", "");
    vi.stubEnv("VESPER_RUNPOD_EXTERNAL_VOLUME_ID", "");
    vi.stubEnv("VESPER_RUNPOD_GLOBAL_VOLUME_ID", "");
    vi.stubEnv("VESPER_RUNPOD_DATA_CENTER", "");
  });
  afterEach(() => { vi.unstubAllEnvs(); });

  it("mounts the S3-backed volume at the existing model root without an AWS key", () => {
    vi.stubEnv("VESPER_RUNPOD_EXTERNAL_VOLUME_ID", "ext_abc");
    const config = runpodConfig();
    if (!config) throw new Error("enabled configuration was not loaded");
    const body = podCreateBody(config, "vesper-d485-fixture", session, createdAt);
    expect(body.mounts).toEqual({ external: [{ volumeId: "ext_abc", path: "/workspace" }] });
    expect(body).not.toHaveProperty("dataCenterIds");
    expect(body).not.toHaveProperty("queue");
    expect(body.env).toMatchObject({
      VESPER_SESSION_PROFILE: "video",
      VESPER_SESSION_IDLE_MINUTES: "off",
      VESPER_SESSION_MAX_MINUTES: "120",
      VESPER_SESSION_CREATED_AT_MS: String(createdAt.getTime()),
    });
    expect(body.ports).toEqual(["8080/http"]);
  });

  it("mounts Global Volume at the model root without forcing a region", () => {
    vi.stubEnv("VESPER_RUNPOD_GLOBAL_VOLUME_ID", "gsb_abc");
    const config = runpodConfig();
    if (!config) throw new Error("enabled configuration was not loaded");
    const body = podCreateBody(config, "vesper-d485-fixture", session, createdAt);
    expect(body.mounts).toEqual({ global: [{ volumeId: "gsb_abc", path: "/workspace" }] });
    expect(body).not.toHaveProperty("dataCenterIds");
    expect(body).not.toHaveProperty("queue");
  });

  it.each([
    Response.json({ code: "SECRET_LOOKING_CODE", detail: "sensitive provider detail" }, { status: 422 }),
    new Response("invalid JSON with sensitive data", { status: 422 }),
    Response.json({ code: "GPU_CONCURRENCY_EXCEEDED", detail: "x".repeat(9_000) }, { status: 422 }),
  ])("keeps the HTTP status but never emits raw or oversized provider text", async (response) => {
    vi.stubEnv("VESPER_RUNPOD_GLOBAL_VOLUME_ID", "gsb_abc");
    const config = runpodConfig();
    if (!config) throw new Error("enabled configuration was not loaded");
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(response));
    const log = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      expect(await provision(config, "vesper-d485-fixture", session, createdAt)).toEqual({
        pod: null, rejected: true, failure: { httpStatus: 422, code: undefined },
      });
      expect(log.mock.calls).toEqual([
        ["[runpod] create refused or unconfirmed", { httpStatus: 422, code: undefined, rejected: true }],
      ]);
    } finally {
      log.mockRestore();
      vi.unstubAllGlobals();
    }
  });

  it("does not silently choose between Global and External Volume", () => {
    vi.stubEnv("VESPER_RUNPOD_GLOBAL_VOLUME_ID", "gsb_abc");
    vi.stubEnv("VESPER_RUNPOD_EXTERNAL_VOLUME_ID", "ext_abc");
    expect(() => runpodConfig()).toThrow(expect.objectContaining({ code: "configuration" }));
  });

  it.each([
    ["", "", ""],
    ["native", "", ""],
    ["native", "ext_abc", "US-IL-1"],
    ["", "s3://bucket", ""],
    ["", "ext_abc", "invalid center"],
  ])("rejects missing, invalid, or ambiguous model storage (%s, %s, %s)", (native, external, center) => {
    vi.stubEnv("VESPER_RUNPOD_VOLUME_ID", native);
    vi.stubEnv("VESPER_RUNPOD_EXTERNAL_VOLUME_ID", external);
    vi.stubEnv("VESPER_RUNPOD_DATA_CENTER", center);
    expect(() => runpodConfig()).toThrow(expect.objectContaining({ code: "configuration" }));
  });
});
