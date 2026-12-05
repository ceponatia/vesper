import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { db, runpodWorkerLease } from "@/server/db";
import { getAdminFileDownload, uploadAdminFile } from "@/server/admin-files";
import { endTestPool, probeIntegrationDb, testPngBuffer, withTempDataRoot } from "@/server/test-support";
import { getRunpodStatus, startRunpod, stopRunpod } from "./controller";
import { importRunpodJob, submitRunpodJob } from "./jobs";
import type { RunpodKind } from "@/contracts/images/runpod";

const ready = await probeIntegrationDb("runpod-controller.int.test", "runpod_worker_lease");

describe.skipIf(!ready)("Runpod spend lease", () => {
  beforeEach(async () => {
    await db().delete(runpodWorkerLease);
    vi.stubEnv("VESPER_RUNPOD_ENABLED", "true");
    vi.stubEnv("VESPER_RUNPOD_API_KEY", "fake-control");
    vi.stubEnv("VESPER_RUNPOD_WORKER_SECRET", "fake-secret".repeat(4));
    vi.stubEnv("VESPER_RUNPOD_IMAGE", `registry.test/worker@sha256:${"0".repeat(64)}`);
    vi.stubEnv("VESPER_RUNPOD_VOLUME_ID", "fake-volume");
    vi.stubEnv("VESPER_RUNPOD_DATA_CENTER", "US-XX-1");
    vi.stubEnv("VESPER_RUNPOD_WATCHDOG_SECRET_NAME", "fake_watchdog");
    vi.stubEnv("VESPER_RUNPOD_CALLBACK_URL", "https://app.test/api/runpod-worker/complete");
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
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
    await Promise.all([startRunpod(), startRunpod()]);
    expect(create).toHaveBeenCalledTimes(1);
    expect(create.mock.calls[0]?.[0]).not.toHaveProperty("queue");
    expect(create.mock.calls[0]?.[0]).toMatchObject({
      gpu: { count: 1 }, dataCenterIds: ["US-XX-1"],
      mounts: { network: [{ volumeId: "fake-volume", path: "/workspace" }] },
    });
  });

  it("holds ambiguous create attempts but releases a definitive capacity refusal", async () => {
    const send = vi.fn(async (_url: string, init: RequestInit) => init.method === "POST"
      ? new Response(null, { status: 503 })
      : Response.json({ pods: [], pagination: { hasNextPage: false, nextCursor: null } }));
    vi.stubGlobal("fetch", send);
    await startRunpod();
    await startRunpod();
    expect(send.mock.calls.filter(([, init]) => init.method === "POST")).toHaveLength(1);
    expect((await getRunpodStatus()).phase).not.toBe("off");

    await db().delete(runpodWorkerLease); // operator confirms the fixture pod was never created
    send.mockResolvedValueOnce(new Response(null, { status: 400 }));
    expect((await startRunpod()).phase).toBe("error");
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
    expect((await startRunpod()).phase).toBe(startPhase);
    expect((await getRunpodStatus()).phase).toBe(statusPhase);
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

  it("routes a still edit and a clip sequentially, then reads both saved outputs with the pod gone", async () => {
    const temp = await withTempDataRoot("vesper-runpod-pilot");
    try {
      const name = "vesper-d485-fixture";
      await db().insert(runpodWorkerLease).values({ id: 1, name, podId: "pod123" });
      const png = await testPngBuffer();
      const mp4 = Buffer.from([0, 0, 0, 12, 0x66, 0x74, 0x79, 0x70, 0, 0, 0, 0]);
      await uploadAdminFile("", "fixture.png", new ReadableStream({
        start(controller) { controller.enqueue(new Uint8Array(png)); controller.close(); },
      }));
      let gone = false;
      let job: { id: string; kind: RunpodKind; phase: "running" | "output" | "saved" } | null = null;
      const send = vi.fn(async (url: string, init: RequestInit) => {
        if (url === "https://api.runpod.io/v2/pods/pod123") {
          return gone ? new Response(null, { status: 404 }) : Response.json({ id: "pod123", name, status: "RUNNING" });
        }
        if (url.endsWith("/status")) return Response.json({ phase: job && job.phase !== "saved" ? "busy" : "ready", job });
        if (url.endsWith("/jobs")) {
          const headers = new Headers(init.headers);
          const id = headers.get("x-job-id");
          const kind = headers.get("x-job-kind");
          if (!id || (kind !== "image" && kind !== "video")) throw new Error("missing admission metadata");
          const body = JSON.parse(String(init.body)) as { image: string };
          expect(Buffer.from(body.image, "base64").subarray(0, 8)).toEqual(png.subarray(0, 8));
          job = { id, kind, phase: "running" };
          return Response.json(job, { status: 202 });
        }
        if (url.endsWith("/output") && job?.phase === "output") {
          const data = job.kind === "image" ? png : mp4;
          return new Response(new Uint8Array(data), { headers: { "content-length": String(data.byteLength) } });
        }
        if (url.endsWith("/ack") && job?.phase === "output") {
          job.phase = "saved";
          return Response.json({ ok: true });
        }
        throw new Error("unexpected fake provider call");
      });
      vi.stubGlobal("fetch", send);
      const outputs: Array<{ path: string; bytes: Buffer }> = [];
      for (const kind of ["image", "video"] as const) {
        const id = randomUUID();
        expect((await submitRunpodJob(id, kind, "Change the lighting", "fixture.png")).job.phase).toBe("running");
        job = { id, kind, phase: "output" };
        const imported = await importRunpodJob(id);
        expect(imported.confirmed).toBe(true);
        outputs.push({ path: imported.path, bytes: kind === "image" ? png : mp4 });
      }
      gone = true;
      for (const output of outputs) {
        const file = await getAdminFileDownload(output.path);
        try {
          expect(await file.handle.readFile()).toEqual(output.bytes);
        } finally {
          await file.handle.close();
        }
      }
    } finally {
      await temp.cleanup();
    }
  });

});
