import { createHmac } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { WIRO_IMAGE_MODELS } from "@vesper/image-models";
import type { ImageModel } from "@vesper/image-core";
import type { ImageGeneratorRun } from "@/contracts/images/image-generator";
import { GET as catalog } from "@/app/api/admin/self/image-models/route";
import { GET as file } from "@/app/api/images/[id]/file/route";
import { db, imageGeneratorRuns } from "@/server/db";
import { createImageAsset, saveOwnedImageBuffer } from "@/server/images";
import {
  apiRequest,
  bindAuthUser,
  endTestPool,
  expectJson,
  probeIntegrationDb,
  purgeOwnerRows,
  routeCtx,
  seedTestUser,
  testPngBuffer,
  withAuthUser,
  withTempDataRoot,
  type TempDataRoot,
} from "@/server/test-support";
import { POST as createRun } from "./runs/route";
import { GET as getRun } from "./runs/[runId]/route";
import { POST as retryCleanup } from "./runs/[runId]/wiro-cleanup/route";

const authState = vi.hoisted(() => ({
  user: { id: "", email: "", name: "Wiro integration", role: "admin" as const },
}));
vi.mock("@/server/auth", async () => (await import("@/server/test-support")).routeAuthModule(authState));

const ready = await probeIntegrationDb("Wiro Image Generator routes", "image_generator_runs");
const RUNS = "/api/admin/self/image-generator/runs";
const CATALOG = "/api/admin/self/image-models";
const INPUT_URL = "https://cdn1.wiro.ai/synthetic/reference.webp";
const OUTPUT_URL = "https://cdn1.wiro.ai/synthetic/output.png";
const TOKEN = "synthetic-task-token";
const KEY = "synthetic-api-key";
const SECRET = "synthetic-secret";
const MODEL = WIRO_IMAGE_MODELS[0];

let temp: TempDataRoot | undefined;
let ownerId = "";
let otherId = "";
let referenceId = "";

beforeAll(async () => {
  if (!ready) return;
  temp = await withTempDataRoot("vesper-wiro");
  const owner = await seedTestUser("wiro-generator-admin", { role: "admin" });
  const other = await seedTestUser("wiro-generator-foreign", { role: "admin" });
  ownerId = owner.id;
  otherId = other.id;
  bindAuthUser(authState, owner);
  const reference = await createImageAsset({ ownerId, kind: "generator_output" });
  expect((await saveOwnedImageBuffer(reference.id, ownerId, await testPngBuffer()))?.status).toBe("ready");
  referenceId = reference.id;
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

afterAll(async () => {
  await purgeOwnerRows([ownerId, otherId]);
  await temp?.cleanup();
  await endTestPool();
});

const accepted = { result: true, errors: [] };

function fakeWiro(png: Buffer, output: "good" | "invalid" | "multiple" = "good") {
  vi.stubEnv("WIRO_API_KEY", KEY);
  vi.stubEnv("WIRO_SECRET", SECRET);
  const calls = { submissions: 0, polls: 0, deletions: 0 };
  const nonces = new Set<string>();
  let acknowledge = false;
  let deleted = false;
  const readableBeforeDeletion: boolean[] = [];

  vi.stubGlobal("fetch", vi.fn(async (input: string | URL, init?: RequestInit): Promise<Response> => {
    const url = new URL(input);
    if (url.href === INPUT_URL || url.href === OUTPUT_URL) {
      if (deleted) return new Response(null, { status: 403 });
      return new Response(output === "invalid" ? "not an image" : new Uint8Array(png));
    }
    expect(url.origin).toBe("https://api.wiro.ai");
    expect(init?.method).toBe("POST");
    const headers = new Headers(init?.headers);
    const nonce = headers.get("x-nonce") ?? "";
    expect(nonce).toMatch(/^\d+$/);
    expect(nonces.has(nonce)).toBe(false);
    nonces.add(nonce);
    expect(headers.get("x-api-key")).toBe(KEY);
    expect(headers.get("x-signature")).toBe(createHmac("sha256", KEY).update(SECRET + nonce).digest("hex"));
    if (url.pathname === "/v1/Tool/Detail") {
      const requested = JSON.parse(String(init?.body)) as { slugowner: string; slugproject: string };
      return Response.json({
        ...accepted,
        tool: [{ ...requested, parameters: [{ items: [
          { id: "prompt", type: "textarea", required: true },
          { id: "inputImage", type: "combinefileinput", required: false },
          ...(requested.slugproject === "seedream-5-5-uncensored-advanced" ? [
            { id: "width", type: "range", required: true, min: 256, max: 4096 },
            { id: "height", type: "range", required: true, min: 256, max: 4096 },
          ] : []),
        ] }] }],
      });
    }
    if (url.pathname.startsWith("/v1/Run/")) {
      calls.submissions += 1;
      expect(url.pathname).toBe(`/v1/Run/${MODEL.slug.slice("wiro/".length)}`);
      if (!(init?.body instanceof FormData)) throw new Error("Expected a multipart task");
      expect(init.body.get("prompt")).toBe("A synthetic blue square");
      expect(init.body.get("width")).toBe("1024");
      expect(init.body.get("height")).toBe("1024");
      expect(init.body.getAll("inputImage")).toHaveLength(1);
      expect(init.body.get("inputImage")).toBeInstanceOf(Blob);
      return Response.json({ ...accepted, taskid: "123", socketaccesstoken: TOKEN });
    }
    expect(init?.body).toBe(JSON.stringify({ tasktoken: TOKEN }));
    if (url.pathname === "/v1/Task/Detail") {
      calls.polls += 1;
      const image = { url: OUTPUT_URL, contenttype: "image/png" };
      return Response.json({
        ...accepted,
        tasklist: [{
          id: "123", status: "task_postprocess_end", pexit: "0",
          outputs: output === "multiple"
            ? [image, { ...image, url: "https://cdn1.wiro.ai/synthetic/second.png" }]
            : [image],
        }],
      });
    }
    expect(url.pathname).toBe("/v1/Task/InputOutputDelete");
    const [settled] = await db().select().from(imageGeneratorRuns).where(eq(imageGeneratorRuns.ownerId, ownerId)).limit(1);
    const imageId = settled?.resultImageId;
    const readable = settled?.status === "succeeded" && typeof imageId === "string"
      ? (await file(apiRequest(`/api/images/${imageId}/file`), routeCtx({ id: imageId }))).ok
      : false;
    readableBeforeDeletion.push(readable);
    calls.deletions += 1;
    if (!acknowledge) return Response.json({ ...accepted, errors: ["ambiguous acknowledgement"] });
    deleted = true;
    return Response.json(accepted);
  }));

  return { calls, readableBeforeDeletion, allowDeletion: () => { acknowledge = true; } };
}

async function startRun(): Promise<string> {
  const response = await createRun(apiRequest(RUNS, {
    body: {
      modelId: MODEL.slug,
      prompt: "A synthetic blue square",
      inputs: { primary: [{ imageId: referenceId }], dedicated: [] },
    },
  }), routeCtx());
  return (await expectJson<{ run: ImageGeneratorRun }>(response, 201)).run.id;
}

async function detail(runId: string): Promise<ImageGeneratorRun> {
  return (await expectJson<{ run: ImageGeneratorRun }>(
    await getRun(apiRequest(`${RUNS}/${runId}`), routeCtx({ runId })), 200,
  )).run;
}

async function readLocalImage(id: string): Promise<ArrayBuffer> {
  const response = await file(apiRequest(`/api/images/${id}/file`), routeCtx({ id }));
  expect(response.status).toBe(200);
  expect(response.headers.get("content-type")).toBe("image/webp");
  return response.arrayBuffer();
}

describe.skipIf(!ready)("Wiro through the Image Generator API", () => {
  it("offers the four models only in the bench and retries deletion without losing saved pixels", async () => {
    const provider = fakeWiro(await testPngBuffer());
    const ordinary = await expectJson<{ models: ImageModel[] }>(await catalog(apiRequest(CATALOG), routeCtx()), 200);
    expect(ordinary.models.every(({ slug }) => !slug.startsWith("wiro/"))).toBe(true);
    const bench = await expectJson<{ models: ImageModel[] }>(
      await catalog(apiRequest(CATALOG, { query: { surface: "imageGenerator" } }), routeCtx()), 200,
    );
    expect(bench.models.filter(({ slug }) => slug.startsWith("wiro/")).map(({ label }) => label))
      .toEqual(WIRO_IMAGE_MODELS.map(({ label }) => label));

    const id = await startRun();
    await vi.waitFor(() => expect(provider.calls.deletions).toBe(1), { timeout: 10_000 });
    const pending = await detail(id);
    expect(pending.status).toBe("succeeded");
    expect(pending.wiroCleanup).toEqual({ pending: 1, held: 0 });
    expect(JSON.stringify(pending)).not.toContain(TOKEN);
    expect(JSON.stringify(pending)).not.toContain("cdn1.wiro.ai");
    const imageId = pending.resultImageId;
    if (!imageId) throw new Error("The run did not commit a local output");
    const before = await readLocalImage(imageId);

    const request = () => apiRequest(`${RUNS}/${id}/wiro-cleanup`, { method: "POST" });
    expect((await withAuthUser(authState, { id: otherId }, () => retryCleanup(request(), routeCtx({ runId: id })))).status).toBe(404);
    expect(provider.calls.deletions).toBe(1);
    provider.allowDeletion();
    const after = await expectJson<{ run: ImageGeneratorRun }>(await retryCleanup(request(), routeCtx({ runId: id })), 200);
    expect(after.run.wiroCleanup).toEqual({ pending: 0, held: 0 });
    expect(await readLocalImage(imageId)).toEqual(before);
    expect(provider.calls).toEqual({ submissions: 1, polls: 1, deletions: 2 });
    expect(provider.readableBeforeDeletion).toEqual([true, true]);
    expect((await fetch(INPUT_URL)).status).toBe(403);
    expect((await fetch(OUTPUT_URL)).status).toBe(403);
  }, 20_000);

  it.each(["invalid", "multiple"] as const)("retains Wiro files when the task's output is %s", async (output) => {
    const provider = fakeWiro(await testPngBuffer(), output);
    const id = await startRun();
    await vi.waitFor(async () => {
      const failed = await detail(id);
      expect(failed.status).toBe("failed");
      expect(failed.resultImageId).toBeNull();
      expect(failed.wiroCleanup).toEqual({ pending: 0, held: 1 });
    }, { timeout: 10_000 });
    const request = apiRequest(`${RUNS}/${id}/wiro-cleanup`, { method: "POST" });
    expect((await retryCleanup(request, routeCtx({ runId: id }))).status).toBe(200);
    expect(provider.calls).toEqual({ submissions: 1, polls: 1, deletions: 0 });
  }, 20_000);
});
