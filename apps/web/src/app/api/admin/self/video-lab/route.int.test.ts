import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { getAdminFileDownload } from "@/server/admin-files";
import { db, runpodVideoRuns } from "@/server/db";
import {
  apiRequest, bindAuthUser, endTestPool, expectApiError, probeIntegrationDb, purgeOwnerRows,
  routeCtx, seedTestUser, withAuthUser, withTempDataRoot, type TempDataRoot,
} from "@/server/test-support";
import { GET, POST } from "./route";
import { GET as legacyHistory } from "./history/route";

const authState = vi.hoisted(() => ({
  user: { id: "", email: "", name: "Video Lab", role: "admin" as const },
}));
vi.mock("@/server/auth", async () => (await import("@/server/test-support")).routeAuthModule(authState));
const ready = await probeIntegrationDb("Video Lab routes", "hosted_video_runs");
const path = "/api/admin/self/video-lab";
const settings = { recipe: "pixverse-text-v1", prompt: "A desk lamp", seconds: 5,
  size: "540p", ratio: "16:9", media: {}, audio: false };
const receipt = { result: true, errors: [], taskid: "101", socketaccesstoken: "fixture-task-token" };
const cdn = "https://cdn1.wiro.ai/fixture/clip.mp4";

let temp: TempDataRoot | undefined;
let ownerId = "";
let otherId = "";
beforeAll(async () => {
  if (!ready) return;
  temp = await withTempDataRoot("vesper-video-lab");
  const owner = await seedTestUser("video-lab-admin", { role: "admin" });
  ownerId = owner.id;
  otherId = (await seedTestUser("video-lab-other", { role: "admin" })).id;
  bindAuthUser(authState, owner);
});
afterEach(() => { vi.unstubAllGlobals(); vi.unstubAllEnvs(); });
afterAll(async () => {
  await purgeOwnerRows([ownerId, otherId]);
  await temp?.cleanup();
  await endTestPool();
});

function post(body: object) {
  return POST(apiRequest(path, { body }), routeCtx());
}
function box(name: string, payload: Buffer) {
  const prefix = Buffer.alloc(8);
  prefix.writeUInt32BE(payload.length + prefix.length);
  prefix.write(name, 4, 4, "ascii");
  return Buffer.concat([prefix, payload]);
}
const clip = Buffer.concat([
  box("ftyp", Buffer.from("isom0000")), box("mdat", Buffer.from("picture")),
  box("moov", box("trak", box("mdia", box("hdlr", Buffer.from("00000000vide"))))),
]);

describe.skipIf(!ready)("Hosted Video Lab", () => {
  it("rejects unsupported fields and unauthenticated access before talking to Wiro", async () => {
    const fetch = vi.fn();
    vi.stubGlobal("fetch", fetch);
    const id = randomUUID();
    await expectApiError(await post({ action: "submit", id, settings: { ...settings, seconds: 3 } }), 400, "invalid_body");
    await expectApiError(await post({ action: "submit", id, settings: { ...settings, recipe: "pixverse-start-end-v1" } }), 400, "invalid_body");
    await withAuthUser(authState, { role: "user" }, async () => {
      await expectApiError(await GET(apiRequest(path), routeCtx()), 404, "not_found");
    });
    expect(fetch).not.toHaveBeenCalled();
  });

  it("reserves once, keeps receipts private, validates durable output, and retries cleanup without a second render", async () => {
    vi.stubEnv("WIRO_API_KEY", "fixture-key");
    vi.stubEnv("WIRO_SECRET", "fixture-secret");
    const id = randomUUID();
    let completeTask = false;
    let validMp4 = false;
    let cleanupAttempts = 0;
    let submissions = 0;
    const fetch = vi.fn(async (request: string | URL, init?: RequestInit) => {
      const url = String(request);
      if (url.endsWith("/Run/pixverse/image-to-video-v6")) {
        submissions++;
        expect(init?.body).toBeInstanceOf(FormData);
        const form = init?.body as FormData;
        expect(form.get("duration")).toBe("5");
        expect(form.get("audioSwitch")).toBe("false");
        expect(form.get("multiClipSwitch")).toBe("false");
        expect(form.get("ratio")).toBe("16:9");
        return Response.json(receipt);
      }
      if (url.endsWith("/Task/Detail")) {
        return Response.json({ ...receipt, tasklist: [{
          id: receipt.taskid, status: completeTask ? "task_postprocess_end" : "task_end",
          pexit: "0", outputs: [{ url: cdn, contenttype: "video/mp4" }],
        }] });
      }
      if (url === cdn) return new Response(validMp4 ? new Uint8Array(clip) : "invalid");
      if (url.endsWith("/Task/InputOutputDelete")) {
        const file = await getAdminFileDownload(`video-${id}.mp4`);
        try { expect(await file.handle.readFile()).toEqual(clip); }
        finally { await file.handle.close(); }
        cleanupAttempts++;
        return Response.json({ result: cleanupAttempts > 1, errors: [] });
      }
      throw new Error("Unexpected network call");
    });
    vi.stubGlobal("fetch", fetch);

    const input = { action: "submit", id, settings };
    for (const response of await Promise.all([post(input), post(input)])) {
      expect(response.status).toBe(200);
      expect(await response.text()).not.toContain(receipt.socketaccesstoken);
    }
    expect(submissions).toBe(1);
    await withAuthUser(authState, { id: otherId }, async () => {
      await expectApiError(await post({ action: "refresh", id }), 404, "not_found");
      expect(await (await GET(apiRequest(path), routeCtx())).json()).toMatchObject({ runs: [] });
    });
    const check = () => post({ action: "refresh", id });
    expect(await (await check()).json()).toMatchObject({ run: { status: "pending" } });
    completeTask = true;
    expect(await (await check()).json()).toMatchObject({ run: { status: "pending" } });
    expect(cleanupAttempts).toBe(0);
    validMp4 = true;
    expect(await (await check()).json()).toMatchObject({ run: { provider: "wiro", status: "saved", cleanup: "pending" } });
    expect(await (await check()).json()).toMatchObject({ run: { status: "saved", cleanup: "complete" } });
    expect(submissions).toBe(1);
    expect(cleanupAttempts).toBe(2);
  });

  it("shows original Runpod results only in their owner's legacy history without a worker credential", async () => {
    const id = randomUUID();
    await db().insert(runpodVideoRuns).values({
      id, ownerId, workerName: "legacy-worker", settings: {
        recipe: "ltx-text-v1", seconds: 3, size: "landscape", prompt: "Old clip", media: {},
      },
      metrics: { workflowSha256: "0".repeat(64), revision: "1".repeat(40), executionMs: 16, seeds: [2] },
      savedAt: new Date(), mediaDigests: {},
    });
    const list = () => legacyHistory(apiRequest(`${path}/history`), routeCtx());
    expect(await (await list()).json()).toMatchObject({ clips: [{
      id, outputPath: `runpod-${id}.mp4`, settings: { recipe: "ltx-text-v1", seed: 2 },
    }] });
    await withAuthUser(authState, { id: otherId }, async () => {
      expect(await (await list()).json()).toMatchObject({ clips: [] });
    });
  });
});
