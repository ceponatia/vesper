import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { eq } from "drizzle-orm";
import { db, runpodWorkerLease, users } from "@/server/db";
import { getAdminFileDownload, uploadAdminFile } from "@/server/admin-files";
import { endTestPool, probeIntegrationDb, seedTestUser, testPngBuffer, withTempDataRoot } from "@/server/test-support";
import { forceStopRunpod, getRunpodStatus, maintainRunpodStartup, startRunpod, stopRunpod } from "./controller";
import { importRunpodJob, recoverVideoLabJob, submitRunpodJob, submitVideoLabJob } from "./jobs";
import type { RunpodKind, RunpodMetrics, RunpodStart } from "@/contracts/images/runpod";

import type { VideoSettings } from "@/contracts/images/video-lab";
import { listVideoHistory } from "./video-history";

const spoolFixture = vi.hoisted(() => ({ read: vi.fn() }));
vi.mock("./video-spool", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./video-spool")>();
  return { ...actual, readVideoSpool: spoolFixture.read };
});

const defaultSession = { profile: "video", idleMinutes: 15, maxMinutes: 60 } satisfies RunpodStart;

const ready = await probeIntegrationDb("runpod-controller.int.test", "runpod_worker_lease");

describe.skipIf(!ready)("Runpod spend lease", () => {
  beforeEach(async () => {
    await db().delete(runpodWorkerLease);
    vi.stubEnv("VESPER_RUNPOD_ENABLED", "true");
    vi.stubEnv("VESPER_RUNPOD_API_KEY", "fake-control");
    vi.stubEnv("VESPER_RUNPOD_WORKER_SECRET", "fake-secret".repeat(4));
    vi.stubEnv("VESPER_RUNPOD_SESSION_IMAGE", `registry.test/worker@sha256:${"0".repeat(64)}`);
    vi.stubEnv("VESPER_RUNPOD_VOLUME_ID", "fake-volume");
    vi.stubEnv("VESPER_RUNPOD_DATA_CENTER", "US-XX-1");
    vi.stubEnv("VESPER_RUNPOD_WATCHDOG_SECRET_NAME", "fake_watchdog");
    vi.stubEnv("VESPER_RUNPOD_CALLBACK_URL", "https://app.test/api/runpod-worker/complete");
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    spoolFixture.read.mockReset();
  });
  afterAll(async () => {
    await db().delete(runpodWorkerLease);
    await endTestPool();
  });

  it("sends only one Create for concurrent starts and does not schedule a delayed paid launch", async () => {
    const create = vi.fn();
    vi.stubGlobal("fetch", async (input: string, init: RequestInit) => {
      if (init.method === "POST") {
        const body = JSON.parse(String(init.body)) as { name: string };
        create(body);
        return Response.json({ id: "pod123", name: body.name, status: "STARTING" }, { status: 201 });
      }
      if (input.includes("?limit")) return Response.json({ pods: [], pagination: { hasNextPage: false, nextCursor: null } });
      return new Response(null, { status: 404 });
    });
    await Promise.all([startRunpod(defaultSession), startRunpod({ ...defaultSession, profile: "image" })]);
    expect(create).toHaveBeenCalledTimes(1);
    expect(create.mock.calls[0]?.[0]).not.toHaveProperty("queue");
    expect(create.mock.calls[0]?.[0]).toMatchObject({
      gpu: { count: 1 }, dataCenterIds: ["US-XX-1"],
      mounts: { network: [{ volumeId: "fake-volume", path: "/workspace" }] },
    });
  });

  it("refuses to spend with only the old pilot image configured", async () => {
    vi.stubEnv("VESPER_RUNPOD_SESSION_IMAGE", "");
    vi.stubEnv("VESPER_RUNPOD_IMAGE", `registry.test/old@sha256:${"f".repeat(64)}`);
    const send = vi.fn();
    vi.stubGlobal("fetch", send);
    await expect(startRunpod(defaultSession)).rejects.toMatchObject({ code: "session_worker_missing" });
    expect(send).not.toHaveBeenCalled();
    expect(await getRunpodStatus()).toMatchObject({ phase: "off", startAvailable: false });
  });

  it("holds ambiguous create attempts but releases a definitive capacity refusal", async () => {
    const send = vi.fn(async (_url: string, init: RequestInit) => init.method === "POST"
      ? new Response(null, { status: 503 })
      : Response.json({ pods: [], pagination: { hasNextPage: false, nextCursor: null } }));
    vi.stubGlobal("fetch", send);
    expect(await startRunpod(defaultSession)).toMatchObject({ phase: "starting", message: expect.stringContaining("HTTP 503") });
    await startRunpod(defaultSession);
    expect(send.mock.calls.filter(([, init]) => init.method === "POST")).toHaveLength(1);
    expect((await getRunpodStatus()).phase).not.toBe("off");

    await db().delete(runpodWorkerLease); // operator confirms the fixture pod was never created
    send.mockResolvedValueOnce(new Response(null, { status: 400 }));
    expect(await startRunpod(defaultSession)).toMatchObject({ phase: "error", message: expect.stringContaining("HTTP 400") });
    expect((await getRunpodStatus()).phase).toBe("off");
  });

  it.each([
    ["GPU_CONCURRENCY_EXCEEDED", "error", "off"],
    ["HIGH_PERFORMANCE_GPU_CONCURRENCY_EXCEEDED", "error", "off"],
    ["UNRECOGNIZED_CONFLICT", "starting", "starting"],
  ])("reconciles HTTP 409 %s without treating an unknown conflict as Off", async (code, startPhase, statusPhase) => {
    vi.stubGlobal("fetch", async (_url: string, init: RequestInit) => init.method === "POST"
      ? Response.json({ code }, { status: 409 })
      : Response.json({ pods: [], pagination: { hasNextPage: false, nextCursor: null } }));
    const result = await startRunpod(defaultSession);
    expect(result.phase).toBe(startPhase);
    expect(result.message).toContain("HTTP 409");
    if (startPhase === "error") expect(result.message).toContain(code);
    else expect(result.message).not.toContain(code);
    expect((await getRunpodStatus()).phase).toBe(statusPhase);
  });

  it("keeps reconciling a late startup but exposes auth and timed-out gateway errors", async () => {
    const name = "vesper-d485-slow-start";
    await db().insert(runpodWorkerLease).values({ id: 1, name, podId: "pod123", createdAt: new Date(Date.now() - 10 * 60_000) });
    let gateway = 404;
    const readyResponse = { phase: "ready", job: null };
    vi.stubGlobal("fetch", async (url: string) => {
      if (!url.endsWith("/status")) return Response.json({ id: "pod123", name, status: "RUNNING" });
      return gateway === 200 ? Response.json(readyResponse) : new Response(null, { status: gateway });
    });
    expect((await getRunpodStatus()).phase).toBe("starting");
    gateway = 401;
    expect(await getRunpodStatus()).toMatchObject({ phase: "error", message: expect.stringContaining("credentials") });
    gateway = 200;
    expect(await getRunpodStatus()).toMatchObject(readyResponse);

    await db().update(runpodWorkerLease).set({ createdAt: new Date(Date.now() - 16 * 60_000) });
    gateway = 503;
    expect(await getRunpodStatus()).toMatchObject({ phase: "error", message: expect.stringContaining("still be billing") });
  });

  it("can stop the exact managed pod while provisioning has not opened admissions", async () => {
    const name = "vesper-d485-provisioning";
    await db().insert(runpodWorkerLease).values({ id: 1, name, podId: "pod123" });
    const providerUrl = "https://api.runpod.io/v2/pods/pod123";
    const send = vi.fn(async (url: string, init: RequestInit) => {
      if (url !== providerUrl) throw new Error("unexpected pod or worker request");
      return init.method === "DELETE" ? new Response(null, { status: 204 })
        : Response.json({ id: "pod123", name, status: "PROVISIONING" });
    });
    vi.stubGlobal("fetch", send);
    expect((await stopRunpod()).phase).toBe("stopping");
    expect(send.mock.calls.filter(([, init]) => init.method === "DELETE")).toHaveLength(1);
  });

  it("does not report Off if a running pod refuses a drain request", async () => {
    const name = "vesper-d485-verified";
    await db().insert(runpodWorkerLease).values({ id: 1, name, podId: "pod123" });
    const send = vi.fn(async (url: string) => {
      if (url.endsWith("/stop")) return new Response(null, { status: 503 });
      if (url.endsWith("/status")) return Response.json({ phase: "busy", job: null });
      return Response.json({ id: "pod123", name, status: "RUNNING" });
    });
    vi.stubGlobal("fetch", send);
    await expect(stopRunpod()).rejects.toMatchObject({ code: "stop_unconfirmed" });
    expect((await getRunpodStatus()).phase).toBe("busy");
  });

  it("reaps only the exact never-ready expired worker, with one concurrent Delete and confirmed removal", async () => {
    const name = `vesper-d485-${randomUUID()}`;
    const providerUrl = "https://api.runpod.io/v2/pods/pod123";
    await db().insert(runpodWorkerLease).values({ id: 1, name, podId: "pod123", createdAt: new Date(Date.now() - 16 * 60_000) });
    let gone = false;
    let confirmed = false;
    const send = vi.fn(async (url: string, init: RequestInit) => {
      if (url === providerUrl) {
        if (init.method === "DELETE") {
          gone = true;
          return new Response(null, { status: 204 });
        }
        if (confirmed) return new Response(null, { status: 404 });
        return Response.json({ id: "pod123", name, status: "RUNNING" });
      }
      if (url.endsWith("/status")) return new Response(null, { status: 503 });
      throw new Error("unexpected URL");
    });
    vi.stubGlobal("fetch", send);
    await Promise.all([maintainRunpodStartup(), maintainRunpodStartup()]);
    expect(gone).toBe(true);
    expect(send.mock.calls.filter(([, init]) => init.method === "DELETE")).toHaveLength(1);
    expect((await db().select().from(runpodWorkerLease))[0]?.terminationRequestedAt).toBeInstanceOf(Date);
    expect((await getRunpodStatus()).phase).toBe("stopping");
    confirmed = true;
    expect(await maintainRunpodStartup()).toBe(false);
    expect((await getRunpodStatus()).phase).toBe("off");
  });

  it("does not release a slow unconfirmed create or terminate a worker of a different name", async () => {
    const name = `vesper-d485-${randomUUID()}`;
    await db().insert(runpodWorkerLease).values({ id: 1, name, createdAt: new Date(Date.now() - 16 * 60_000) });
    let observed = false;
    const send = vi.fn(async (url: string) => {
      if (url.includes("?limit")) return Response.json({
        pods: observed ? [{ id: "pod123", name, status: "RUNNING" }] : [],
        pagination: { nextCursor: null, hasNextPage: false },
      });
      if (url.endsWith("/status")) return new Response(null, { status: 503 });
      return Response.json({ id: "pod123", name: "not-this-lease", status: "RUNNING" });
    });
    vi.stubGlobal("fetch", send);
    expect(await maintainRunpodStartup()).toBe(true);
    expect((await db().select().from(runpodWorkerLease))[0]?.podId).toBeNull();
    observed = true;
    expect(await maintainRunpodStartup()).toBe(true);
    expect((await db().select().from(runpodWorkerLease))[0]?.providerSeenAt).toBeNull();
    expect(send.mock.calls.filter(([url]) => url.includes("?limit"))).toHaveLength(2);
    expect((await getRunpodStatus()).phase).toBe("error");
  });

  it("retains a Create receipt that never became visible, without launching another pod", async () => {
    const name = `vesper-d485-${randomUUID()}`;
    await db().insert(runpodWorkerLease).values({ id: 1, name, podId: "pod123", createdAt: new Date(Date.now() - 16 * 60_000) });
    const send = vi.fn(async (_url: string, _init: RequestInit) => new Response(null, { status: 404 }));
    vi.stubGlobal("fetch", send);
    expect(await maintainRunpodStartup()).toBe(true);
    expect(await startRunpod(defaultSession)).toMatchObject({ phase: "error", message: expect.stringContaining("Start was not confirmed") });
    expect(send.mock.calls.every(([, init]) => !init.method)).toBe(true);
    expect((await db().select().from(runpodWorkerLease))[0]?.podId).toBe("pod123");
  });

  it("keeps a formerly ready worker during a proxy outage unless Force targets that exact lease", async () => {
    const name = `vesper-d485-${randomUUID()}`;
    const providerUrl = "https://api.runpod.io/v2/pods/pod123";
    await db().insert(runpodWorkerLease).values({ id: 1, name, podId: "pod123", createdAt: new Date(Date.now() - 16 * 60_000) });
    let visible = true;
    let available = true;
    const send = vi.fn(async (url: string, init: RequestInit) => {
      if (url === providerUrl) {
        if (init.method === "DELETE") {
          visible = false;
          return new Response(null, { status: 204 });
        }
        return visible ? Response.json({ id: "pod123", name, status: "RUNNING" }) : new Response(null, { status: 404 });
      }
      if (url.endsWith("/status")) return available
        ? Response.json({ phase: "ready", job: null }) : new Response(null, { status: 503 });
      throw new Error("unexpected request");
    });
    vi.stubGlobal("fetch", send);
    expect(await getRunpodStatus()).toMatchObject({ phase: "ready" });
    expect((await db().select().from(runpodWorkerLease))[0]?.readyAt).toBeInstanceOf(Date);
    available = false;
    expect(await maintainRunpodStartup()).toBe(true);
    expect(await getRunpodStatus()).toMatchObject({ phase: "error", forceStopLease: name });
    await expect(forceStopRunpod("vesper-d485-other")).rejects.toMatchObject({ code: "force_stop_unavailable" });
    expect(visible).toBe(true);
    await expect(forceStopRunpod(name)).resolves.toMatchObject({ phase: "stopping" });
    expect((await getRunpodStatus()).phase).toBe("off");
  });

  it("routes successive clips through one video worker and reads both saved outputs with the pod gone", async () => {
    const temp = await withTempDataRoot("vesper-runpod-pilot");
    const owner = await seedTestUser("runpod-video-owner");
    try {
      const name = "vesper-d485-fixture";
      await db().insert(runpodWorkerLease).values({ id: 1, name, podId: "pod123" });
      const png = await testPngBuffer();
      const clips = new Map<string, Buffer>();
      await uploadAdminFile("", "fixture.png", new ReadableStream({
        start(controller) { controller.enqueue(new Uint8Array(png)); controller.close(); },
      }));
      const endFrame = await testPngBuffer(8, 6);
      await uploadAdminFile("", "end.png", new ReadableStream({
        start(controller) { controller.enqueue(new Uint8Array(endFrame)); controller.close(); },
      }));
      const recipe = "ltx-first-last-v1";
      vi.stubEnv("VESPER_RUNPOD_SPOOL_BUCKET", "fixture-private-bucket");
      vi.stubEnv("VESPER_RUNPOD_SPOOL_REGION", "us-east-1");
      vi.stubEnv("VESPER_RUNPOD_SPOOL_ACCESS_KEY", "fake-fixture-key");
      vi.stubEnv("VESPER_RUNPOD_SPOOL_SECRET_KEY", "fake-fixture-secret");
      const media = { startFrame: { kind: "file", path: "fixture.png" }, endFrame: { kind: "file", path: "end.png" } } as const;
      const settings: VideoSettings = { recipe, seconds: 5, size: "portrait", seed: 7, prompt: "Change the lighting", media };
      const metrics: RunpodMetrics = {
        workflowSha256: "0".repeat(64), revision: "1".repeat(40), seeds: [7], executionMs: 100,
        video: { width: 384, height: 640, fps: 24, frames: 121 },
      };
      let gone = false;
      let configured = false;
      let job: { id: string; kind: RunpodKind; phase: "running" | "output" | "saved"; metrics?: RunpodMetrics } | null = null;
      const session = {
        profile: "video", stage: "ready", cachedPossible: false, idleMinutes: 15,
        idleClosesAtMs: 2_000_000_000_000, admissionClosesAtMs: 2_000_000_001_000, readyFromCreateMs: 10,
      };
      const send = vi.fn(async (url: string, init: RequestInit) => {
        if (url === "https://api.runpod.io/v2/pods/pod123") {
          return gone ? new Response(null, { status: 404 }) : Response.json({ id: "pod123", name, status: "RUNNING" });
        }
        if (url.endsWith("/status")) return Response.json({
          phase: job && job.phase !== "saved" ? "busy" : "ready", job, session,
          videoRecipes: configured ? [recipe] : undefined, acceptsVideoSpool: configured,
        });
        if (url.endsWith("/jobs")) {
          const headers = new Headers(init.headers);
          const id = headers.get("x-job-id");
          const kind = headers.get("x-job-kind");
          if (!id || (kind !== "image" && kind !== "video")) throw new Error("missing admission metadata");
          const body: unknown = JSON.parse(String(init.body));
          if (configured) {
            expect(body).toMatchObject({ prompt: settings.prompt, video: {
              recipe, seconds: 5, size: "portrait", seed: 7,
              media: { startFrame: expect.stringMatching(/^iVBOR/), endFrame: expect.stringMatching(/^iVBOR/) },
              spoolPut: expect.stringMatching(/^https:\/\/fixture-private-bucket\.s3\.us-east-1\.amazonaws\.com/),
            } });
            expect(JSON.stringify(body)).not.toContain(".png");
          } else expect(body).toMatchObject({ image: expect.stringMatching(/^iVBOR/) });
          job = { id, kind, phase: "running" };
          return Response.json(job, { status: 202 });
        }
        if (url.endsWith("/output") && job?.phase === "output") {
          const data = clips.get(job.id);
          if (!data || !url.endsWith(`/jobs/${job.id}/output`)) throw new Error("unexpected output identity");
          return new Response(new Uint8Array(data), { headers: { "content-length": String(data.byteLength) } });
        }
        if (job?.phase === "output" && url.endsWith(`/jobs/${job.id}/ack`)) {
          if (configured) expect((await listVideoHistory(owner.id)).clips).toHaveLength(1);
          job.phase = "saved";
          return Response.json({ ok: true });
        }
        throw new Error("unexpected fake provider call");
      });
      vi.stubGlobal("fetch", send);
      const outputs: Array<{ path: string; bytes: Buffer }> = [];
      await expect(submitRunpodJob(randomUUID(), "image", "Change the lighting", "fixture.png"))
        .rejects.toMatchObject({ code: "wrong_profile" });
      await expect(submitVideoLabJob(randomUUID(), owner.id, settings)).rejects.toMatchObject({ code: "recipe_unavailable" });
      for (const mode of ["legacy", "lab"] as const) {
        const kind = "video";
        configured = mode === "lab";
        const id = randomUUID();
        const mp4 = Buffer.from([0, 0, 0, 12, 0x66, 0x74, 0x79, 0x70, 0, 0, 0, outputs.length]);
        clips.set(id, mp4);
        const submitted = configured ? await submitVideoLabJob(id, owner.id, settings)
          : await submitRunpodJob(id, kind, "Change the lighting", "fixture.png");
        expect(submitted.job.phase).toBe("running");
        expect((await listVideoHistory(owner.id)).clips).toEqual([]);
        job = { id, kind, phase: "output", metrics: configured ? metrics : undefined };
        if (configured) {
          job.metrics = { ...metrics, video: { width: 384, height: 640, fps: 24, frames: 73 } };
          await expect(importRunpodJob(id)).rejects.toMatchObject({ code: "output_invalid" });
          job.metrics = metrics;
        }
        if (configured) {
          // The complete callback never arrived. Simulate the pod gone,
          // recover the same receipt from private storage, and never resubmit.
          gone = true;
          spoolFixture.read.mockResolvedValue({ bytes: mp4, metrics });
          await expect(recoverVideoLabJob("foreign", id)).rejects.toMatchObject({ code: "not_found" });
          const recovered = await recoverVideoLabJob(owner.id, id);
          expect(await recoverVideoLabJob(owner.id, id)).toEqual(recovered);
          expect(spoolFixture.read).toHaveBeenCalledTimes(1);
          outputs.push({ path: recovered.path, bytes: mp4 });
        } else {
          const imported = await importRunpodJob(id);
          expect(imported.confirmed).toBe(true);
          outputs.push({ path: imported.path, bytes: mp4 });
        }
      }
      gone = true;
      expect(send.mock.calls.filter(([url]) => url.endsWith("/jobs"))).toHaveLength(2);
      const history = await listVideoHistory(owner.id);
      expect(history.clips).toHaveLength(1);
      expect(history.clips[0]).toMatchObject({ settings, metrics, outputPath: outputs[1]?.path, mediaDigests: {
        startFrame: expect.stringMatching(/^[a-f0-9]{64}$/), endFrame: expect.stringMatching(/^[a-f0-9]{64}$/),
      } });
      expect(history.clips[0]?.mediaDigests.startFrame).not.toBe(history.clips[0]?.mediaDigests.endFrame);
      expect((await listVideoHistory("other-owner")).clips).toEqual([]);
      expect((await listVideoHistory("other-owner", history.clips[0]?.id)).clips).toEqual([]);
      for (const output of outputs) {
        const file = await getAdminFileDownload(output.path);
        try {
          expect(await file.handle.readFile()).toEqual(output.bytes);
        } finally {
          await file.handle.close();
        }
      }
    } finally {
      await db().delete(users).where(eq(users.id, owner.id));
      await temp.cleanup();
    }
  });

});
