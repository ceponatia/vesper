import { createHmac } from "node:crypto";
import fs from "node:fs/promises";
import { and, eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { WIRO_SEEDREAM_55_MODELS } from "@vesper/image-system/catalog";
import type { ImageLabExperiment } from "@vesper/image-system/lab";
import type { ImageModel } from "@vesper/image-system";
import { imageGeneratorDiagnosticCode, type ImageGeneratorCreateRunRequest, type ImageGeneratorRun } from "@/contracts/images/image-generator";
import { imageGeneratorRunOutputsOf } from "@/contracts/images/image-generator-outputs";
import { catalogWorkflows, type ImageCatalogModel, wiroCatalog } from "@/contracts/images/image-model-catalog";
import { POST as createLabExperiment } from "@/app/api/admin/self/image-lab/experiments/route";
import { DELETE as deleteLabExperiment, GET as getLabExperiment, POST as recoverLabExperiment } from "@/app/api/admin/self/image-lab/experiments/[experimentId]/route";
import { PATCH as updateModel } from "@/app/api/admin/self/image-models/[modelId]/route";
import { GET as catalog } from "@/app/api/admin/self/image-models/route";
import { GET as file } from "@/app/api/images/[id]/file/route";
import { imageModelOptionLabel } from "@/lib/image-model-option-label";
import { imageGeneratorApi } from "@/lib/client/api/image-generator";
import { runWiroImageModel } from "@/server/ai";
import { characters, db, imageGeneratorRuns, imageLabExperiments, imageModels, images } from "@/server/db";
import { absoluteImagePath, createImageAsset, imageMeta, saveOwnedImageBuffer } from "@/server/images";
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
import { DELETE as deleteRun, GET as getRun } from "./runs/[runId]/route";
import { POST as discardRun } from "./runs/[runId]/discard/route";
import { POST as retryCleanup } from "./runs/[runId]/wiro-cleanup/route";

const authState = vi.hoisted(() => ({
  user: { id: "", email: "", name: "Wiro integration", role: "admin" as const },
}));
vi.mock("@/server/auth", async () => (await import("@/server/test-support")).routeAuthModule(authState));
const receiptWrite = vi.hoisted(() => ({ failNext: false }));
vi.mock("@/server/images/image-generator-wiro-cleanup", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/server/images/image-generator-wiro-cleanup")>();
  return {
    ...actual,
    async recordWiroTask(...args: Parameters<typeof actual.recordWiroTask>) {
      if (!receiptWrite.failNext) return actual.recordWiroTask(...args);
      receiptWrite.failNext = false;
      return false;
    },
  };
});

const ready = await probeIntegrationDb("Wiro Image Generator routes", "image_generator_runs");
const RUNS = "/api/admin/self/image-generator/runs";
const CATALOG = "/api/admin/self/image-models";
const OUTPUT_URL = "https://cdn1.wiro.ai/synthetic/output.png";
const TOKEN = "synthetic-task-token";
const TASK_ID = "123";
const KEY = "synthetic-api-key";
const SECRET = "synthetic-secret";
const MODEL = WIRO_SEEDREAM_55_MODELS[0];
const PROMPT = "A synthetic blue square";

let temp: TempDataRoot | undefined;
let ownerId = "";
let otherId = "";
let referenceId = "";
const referenceIds: string[] = [];

beforeAll(async () => {
  if (!ready) return;
  temp = await withTempDataRoot("vesper-wiro");
  const owner = await seedTestUser("wiro-generator-admin", { role: "admin" });
  const other = await seedTestUser("wiro-generator-foreign", { role: "admin" });
  ownerId = owner.id;
  otherId = other.id;
  bindAuthUser(authState, owner);
  for (let i = 0; i < 11; i += 1) {
    const reference = await createImageAsset({ ownerId, kind: "generator_output" });
    expect((await saveOwnedImageBuffer(reference.id, ownerId, await testPngBuffer(8 + i, 8)))?.status).toBe("ready");
    referenceIds.push(reference.id);
  }
  referenceId = referenceIds[0] ?? "";
});

afterEach(() => {
  receiptWrite.failNext = false;
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

afterAll(async () => {
  await purgeOwnerRows([ownerId, otherId]);
  await temp?.cleanup();
  await endTestPool();
});

const accepted = { result: true, errors: [] };

function fixtureItems(project: string) {
  const binding = WIRO_SEEDREAM_55_MODELS.find(({ slug }) => slug === `wiro/bytedance/${project}`)?.binding;
  // A synthetic difference between sibling schemas catches reuse of the wrong endpoint's defaults.
  const resolutionDefault = project === "seedream-5-5-uncensored" ? "1.5k" : "1k";
  const widthDefault = project === "seedream-5-5-advanced" ? "1200" : undefined;
  return [
    { id: "prompt", type: "textarea", required: true },
    { id: "inputImage", type: "combinefileinput", required: false },
    ...(binding === "advanced" ? [
      { id: "width", type: "range", required: true, minvalue: "256", maxvalue: "4096", defaultvalue: widthDefault },
      { id: "height", type: "range", required: true, minvalue: "256", maxvalue: "4096" },
    ] : []),
    ...(binding === "standard" ? [
      { id: "resolution", type: "select", required: true, options: ["1k", "1.5k", "2k"], defaultvalue: resolutionDefault },
      { id: "aspectRatio", type: "select", required: false, options: ["auto", "3:4"], defaultvalue: "auto" },
    ] : []),
    ...(binding ? [
      { id: "outputFormat", type: "select", required: false, options: ["png", "jpeg"], defaultvalue: "png" },
      { id: "background", type: "select", required: false, options: ["auto", "transparent", "opaque"], defaultvalue: "auto" },
      { id: "watermark", type: "checkbox", required: false, defaultvalue: "0" },
      { id: "safetySetting", type: "select", required: false, options: ["default"], defaultvalue: "default" },
    ] : []),
  ];
}

function fakeWiro(png: Buffer, output: "good" | "invalid" | "multiple" = "good", lane: "generator" | "lab" = "generator") {
  vi.stubEnv("WIRO_API_KEY", KEY);
  vi.stubEnv("WIRO_SECRET", SECRET);
  vi.stubEnv("WIRO_LAYERIZE_ENABLED", undefined);
  const calls = { submissions: 0, polls: 0, downloads: 0, deletions: 0 };
  const nonces = new Set<string>();
  let acknowledge = false;
  let downloadValid = output !== "invalid";
  let submittedRunId: string | undefined;
  const receiptBeforePoll: boolean[] = [];
  const readableBeforeDeletion: boolean[] = [];
  const submissions: { path: string; body: FormData | Record<string, unknown> }[] = [];

  vi.stubGlobal("fetch", vi.fn(async (input: string | URL, init?: RequestInit): Promise<Response> => {
    const url = new URL(input);
    if (url.href === OUTPUT_URL) {
      calls.downloads += 1;
      return new Response(!downloadValid ? "not an image" : new Uint8Array(png));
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
        tool: [{ ...requested, parameters: [{ items: fixtureItems(requested.slugproject) }] }],
      });
    }
    if (url.pathname.startsWith("/v1/Run/")) {
      if (lane === "lab") {
        const [lab] = await db().select().from(imageLabExperiments).where(and(
          eq(imageLabExperiments.ownerId, ownerId), eq(imageLabExperiments.status, "running"),
        )).limit(1);
        expect(imageMeta(lab?.meta).wiroSubmissionStarted).toBe(true);
        expect(imageMeta(lab?.meta).wiroTask).toBeUndefined();
      }
      calls.submissions += 1;
      const body = init?.body instanceof FormData ? init.body : JSON.parse(String(init?.body)) as Record<string, unknown>;
      submissions.push({ path: url.pathname, body });
      return Response.json({ ...accepted, taskid: TASK_ID, socketaccesstoken: TOKEN });
    }
    expect(init?.body).toBe(JSON.stringify({ tasktoken: TOKEN }));
    if (url.pathname === "/v1/Task/Detail") {
      calls.polls += 1;
      const [running] = await db().select().from(imageGeneratorRuns).where(and(
        eq(imageGeneratorRuns.ownerId, ownerId),
        eq(imageGeneratorRuns.status, "running"),
      )).limit(1);
      if (lane === "lab") {
        const [lab] = await db().select().from(imageLabExperiments).where(and(
          eq(imageLabExperiments.ownerId, ownerId), eq(imageLabExperiments.status, "running"),
        )).limit(1);
        if (lab) {
          submittedRunId = lab.id;
          receiptBeforePoll.push(imageMeta(lab.meta).wiroTask === TOKEN && imageMeta(lab.meta).wiroTaskId === TASK_ID);
        }
      } else {
        submittedRunId = running?.id;
        receiptBeforePoll.push(imageMeta(imageMeta(running?.meta).wiroTasks)["1"] === TOKEN);
      }
      const image = { url: OUTPUT_URL, contenttype: "image/png" };
      return Response.json({
        ...accepted,
        tasklist: [{
          id: TASK_ID, status: "task_postprocess_end", pexit: "0",
          outputs: output === "multiple"
            ? [image, { ...image, url: "https://cdn1.wiro.ai/synthetic/second.png" }]
            : [image],
        }],
      });
    }
    expect(url.pathname).toBe("/v1/Task/InputOutputDelete");
    const settled = submittedRunId === undefined ? undefined : lane === "lab"
      ? (await db().select().from(imageLabExperiments).where(eq(imageLabExperiments.id, submittedRunId)).limit(1))[0]
      : await storedRun(submittedRunId);
    const imageId = settled?.resultImageId;
    const readable = settled?.status === "succeeded" && typeof imageId === "string"
      ? (await viewImage(imageId)).ok
      : false;
    readableBeforeDeletion.push(readable);
    calls.deletions += 1;
    if (!acknowledge) return Response.json({ ...accepted, errors: ["ambiguous acknowledgement"] });
    return Response.json(accepted);
  }));

  return { calls, submissions, receiptBeforePoll, readableBeforeDeletion, allowDeletion: () => { acknowledge = true; }, fixDownload: () => { downloadValid = true; } };
}

async function startRun(imageCount = 1, overrides?: Partial<ImageGeneratorCreateRunRequest>): Promise<string> {
  const response = await createRun(apiRequest(RUNS, {
    body: {
      modelId: MODEL.slug,
      prompt: PROMPT,
      inputs: { primary: [{ imageId: referenceId }], dedicated: [] },
      controls: { imageCount },
      ...overrides,
    },
  }), routeCtx());
  return (await expectJson<{ run: ImageGeneratorRun }>(response, 201)).run.id;
}

async function detail(runId: string): Promise<ImageGeneratorRun> {
  return (await expectJson<{ run: ImageGeneratorRun }>(
    await getRun(apiRequest(`${RUNS}/${runId}`), routeCtx({ runId })), 200,
  )).run;
}

async function storedRun(runId: string) {
  const [row] = await db().select().from(imageGeneratorRuns).where(eq(imageGeneratorRuns.id, runId)).limit(1);
  return row;
}

function viewImage(id: string): Promise<Response> {
  return file(apiRequest(`/api/images/${id}/file`), routeCtx({ id }));
}

async function readLocalImage(id: string): Promise<ArrayBuffer> {
  const response = await viewImage(id);
  expect(response.status).toBe(200);
  expect(response.headers.get("content-type")).toBe("image/webp");
  expect(response.headers.get("cache-control")).toMatch(/^private,/);
  return response.arrayBuffer();
}

describe.skipIf(!ready)("Wiro through the image bench APIs", () => {
  it.each(["good", "discard", "discard-no-ack", "recover"] as const)("applies the shared switch and handles a %s Lab import", async (output) => {
    const provider = fakeWiro(await testPngBuffer(), output === "good" ? "good" : "invalid", "lab");
    if (output !== "discard-no-ack") provider.allowDeletion();
    const labUrl = "/api/admin/self/image-lab/experiments";
    const [original] = await db().select({ enabled: imageModels.enabled }).from(imageModels).where(eq(imageModels.slug, MODEL.slug));
    if (!original) throw new Error("The reviewed Wiro catalog model was not seeded");
    const setEnabled = (enabled: boolean) => updateModel(apiRequest(`${CATALOG}/${encodeURIComponent(MODEL.slug)}`, {
      method: "PATCH", body: { enabled },
    }), routeCtx({ modelId: MODEL.slug }));
    const [character] = await db().insert(characters).values({ name: "Synthetic comparison subject", ownerId })
      .returning({ id: characters.id });
    if (!character) throw new Error("Could not create the comparison subject");
    const portrait = await createImageAsset({ ownerId, kind: "avatar", entityKind: "character", entityId: character.id });
    expect((await saveOwnedImageBuffer(portrait.id, ownerId, await testPngBuffer()))?.status).toBe("ready");
    await db().update(characters).set({ avatarImageId: portrait.id, acceptedAvatarImageId: portrait.id })
      .where(eq(characters.id, character.id));

    const createComparison = () => createLabExperiment(apiRequest(labUrl, {
      body: { kind: "baseline_portrait", characterId: character.id, comparisonModelSlug: MODEL.slug, instruction: PROMPT },
    }), routeCtx());
    try {
      await expectJson(await setEnabled(false), 200);
      const { models } = await expectJson<{ models: ImageCatalogModel[] }>(await catalog(apiRequest(CATALOG), routeCtx()), 200);
      expect(models.find(({ slug }) => slug === MODEL.slug)).toMatchObject({
        enabled: false,
        workflows: {
          generator: "Disabled in Image Models",
          labComparison: "Disabled in Image Models",
          portrait: "Disabled in Image Models",
          variant: "Disabled in Image Models",
        },
      });
      await expectJson(await createComparison(), 400);
      await expectJson(await createRun(apiRequest(RUNS, { body: { modelId: MODEL.slug, prompt: PROMPT } }), routeCtx()), 400);
      expect(provider.calls.submissions).toBe(0);
      await expectJson(await setEnabled(true), 200);
      const enabled = await expectJson<{ models: ImageCatalogModel[] }>(await catalog(apiRequest(CATALOG), routeCtx()), 200);
      const endpoint = enabled.models.find(({ slug }) => slug === MODEL.slug);
      if (!endpoint) throw new Error("The Wiro endpoint is absent from the admin catalog");
      expect(endpoint.id).toBe(MODEL.slug);
      expect(imageModelOptionLabel(endpoint)).toBe(`${endpoint.description} (Wiro)`);
      expect(endpoint.workflows).toMatchObject({
        generator: null, labComparison: null, pinnedLab: "Requires an immutable provider revision",
        portrait: null, variant: null, scene: "Requires a compatible enabled task profile",
      });
      const labDetail = async (experimentId: string) => expectJson<{ experiment: ImageLabExperiment }>(
        await getLabExperiment(apiRequest(`${labUrl}/${experimentId}`), routeCtx({ experimentId })), 200,
      );
      if (output === "good") {
        const pinned = await expectJson<{ experiment: ImageLabExperiment }>(await createLabExperiment(apiRequest(labUrl, {
          body: { kind: "control_probe", modelSlug: MODEL.slug, inputs: [{ position: 1, role: "pose", imageId: referenceId }] },
        }), routeCtx()), 201);
        await vi.waitFor(async () => {
          expect((await labDetail(pinned.experiment.id)).experiment.failureCode).toBe("image_lab.version_unpinned");
        }, { timeout: 10_000 });
        expect(provider.calls.submissions).toBe(0);
      }
      const { experiment } = await expectJson<{ experiment: ImageLabExperiment }>(await createComparison(), 201);
      const status = output === "good" ? "succeeded" : "failed";
      await vi.waitFor(async () => expect((await labDetail(experiment.id)).experiment.status).toBe(status), { timeout: 10_000 });
      const body = await labDetail(experiment.id);
      expect(body.experiment).toMatchObject({
        status, modelSlug: MODEL.slug, comparisonModelSlug: MODEL.slug,
        requestedVersionId: null, executedVersionId: null, predictionId: null,
      });
      expect(JSON.stringify(body)).not.toContain(TOKEN);
      expect(provider.receiptBeforePoll).toEqual([true]);
      if (output === "good") {
        await vi.waitFor(() => expect(provider.readableBeforeDeletion).toEqual([true]), { timeout: 10_000 });
      } else {
        const [failed] = await db().select().from(imageLabExperiments).where(eq(imageLabExperiments.id, experiment.id));
        expect(imageMeta(failed?.meta)).toMatchObject({
          wiroSubmissionStarted: true, wiroTask: TOKEN, wiroTaskId: TASK_ID,
        });
        expect(body.experiment).toMatchObject({ wiroRecovery: "available" });
      }
      expect(provider.calls).toEqual({ submissions: 1, polls: 1, downloads: 1, deletions: output === "good" ? 1 : 0 });
      const experimentUrl = `${labUrl}/${experiment.id}`;
      if (output === "discard") {
        const [row] = await db().select().from(imageLabExperiments).where(eq(imageLabExperiments.id, experiment.id));
        if (!row) throw new Error("Missing Wiro comparison fixture");
        await db().update(imageLabExperiments).set({ meta: {
          ...imageMeta(row.meta), wiroDiscardClaim: "interrupted-discard", wiroDiscardAt: Date.now() - 60 * 60_000,
        } }).where(eq(imageLabExperiments.id, experiment.id));
        expect((await labDetail(experiment.id)).experiment).toMatchObject({ wiroRecovery: "unavailable" });
        await expectJson(await recoverLabExperiment(apiRequest(experimentUrl, { method: "POST" }),
          routeCtx({ experimentId: experiment.id })), 409);
        expect(provider.calls).toEqual({ submissions: 1, polls: 1, downloads: 1, deletions: 0 });
        await db().update(imageLabExperiments).set({ meta: row.meta }).where(eq(imageLabExperiments.id, experiment.id));
        await expectJson(await deleteLabExperiment(apiRequest(experimentUrl, { method: "DELETE" }),
          routeCtx({ experimentId: experiment.id })), 200);
        expect(provider.calls).toEqual({ submissions: 1, polls: 2, downloads: 1, deletions: 1 });
      }
      if (output === "recover") {
        provider.fixDownload();
        await vi.waitFor(async () => {
          const response = await recoverLabExperiment(apiRequest(experimentUrl, { method: "POST" }),
            routeCtx({ experimentId: experiment.id }));
          expect(response.status).toBe(202);
        }, { timeout: 5_000 });
        await vi.waitFor(() => expect(provider.readableBeforeDeletion).toEqual([true]), { timeout: 10_000 });
        expect((await labDetail(experiment.id)).experiment).toMatchObject({ status: "succeeded", predictionId: null });
        expect(provider.calls).toEqual({ submissions: 1, polls: 2, downloads: 2, deletions: 1 });
      }
      if (output === "discard-no-ack") {
        const ctx = routeCtx({ experimentId: experiment.id });
        await expectJson(await deleteLabExperiment(apiRequest(experimentUrl, { method: "DELETE" }), ctx), 409);
        const held = await labDetail(experiment.id);
        expect(held.experiment).toMatchObject({ status: "failed", wiroRecovery: "unavailable" });
        expect(JSON.stringify(held)).not.toContain(TOKEN);
        await expectJson(await recoverLabExperiment(apiRequest(experimentUrl, { method: "POST" }), ctx), 409);
        await expectJson(await deleteLabExperiment(apiRequest(experimentUrl, { method: "DELETE" }), ctx), 409);
        expect(provider.calls).toEqual({ submissions: 1, polls: 2, downloads: 1, deletions: 1 });
      }
      const submission = provider.submissions[0];
      expect(submission?.path).toBe(`/v1/Run/${MODEL.slug.slice("wiro/".length)}`);
      if (!(submission?.body instanceof FormData)) throw new Error("Expected a reference edit");
      expect(submission.body.getAll("inputImage")).toHaveLength(1);
    } finally {
      // This source-managed row now owns seeded portrait profiles. Restore the
      // flag without deleting the model (which would cascade-delete those profiles).
      await db().update(imageModels).set({ enabled: original.enabled }).where(eq(imageModels.slug, MODEL.slug));
    }
  }, 20_000);

  it("keeps the receipt failure and reconciliation guidance when Wiro already created the task", async () => {
    const provider = fakeWiro(await testPngBuffer());
    receiptWrite.failNext = true;

    const id = await startRun(2);
    await vi.waitFor(async () => {
      const failed = await detail(id);
      expect(failed).toMatchObject({
        status: "failed",
        resultImageId: null,
        failureCode: "image.receipt_unacknowledged",
        error: expect.stringContaining("Reconcile the existing run before generating again"),
        predictionId: TASK_ID,
        result: { submission: "confirmed", spent: true },
      });
      expect(imageGeneratorRunOutputsOf(failed)).toMatchObject([
        { index: 1, failureCode: "image.receipt_unacknowledged", submission: "confirmed" },
      ]);
      expect(JSON.stringify(failed)).not.toContain(TOKEN);
    }, { timeout: 10_000 });
    expect(provider.calls).toEqual({ submissions: 1, polls: 0, downloads: 0, deletions: 0 });
  }, 20_000);

  it("reports all Wiro endpoints in Settings and retries Generator cleanup without losing saved pixels", async () => {
    const dimensions = { width: 16, height: 12 };
    const provider = fakeWiro(await testPngBuffer(dimensions.width, dimensions.height));
    const ordinary = await expectJson<{ models: ImageCatalogModel[] }>(await catalog(apiRequest(CATALOG), routeCtx()), 200);
    expect(ordinary.models.filter(({ slug }) => slug.startsWith("wiro/")).map(({ slug, description, workflows }) => ({
      slug, description, workflows: Object.keys(workflows).sort(),
    }))).toEqual(wiroCatalog.map(({ slug, description }) => ({ slug, description, workflows: Object.keys(catalogWorkflows).sort() })));
    const bench = await expectJson<{ models: ImageModel[]; layerizeAvailable: boolean }>(
      await catalog(apiRequest(CATALOG, { query: { surface: "imageGenerator" } }), routeCtx()), 200,
    );
    expect(bench.layerizeAvailable).toBe(false);
    expect(bench.models.filter(({ slug }) => slug.startsWith("wiro/")).map(({ label }) => label))
      .toEqual(wiroCatalog.map(({ description }) => description));

    const id = await startRun();
    await vi.waitFor(() => expect(provider.calls.deletions).toBe(1), { timeout: 10_000 });
    const pending = await detail(id);
    expect(pending.status).toBe("succeeded");
    expect(pending.wiroCleanup).toEqual({ pending: 1, held: 0 });
    expect(provider.receiptBeforePoll).toEqual([true]);
    const submission = provider.submissions[0];
    expect(submission?.path).toBe(`/v1/Run/${MODEL.slug.slice("wiro/".length)}`);
    if (!(submission?.body instanceof FormData)) throw new Error("Expected a multipart task");
    expect(submission.body.get("prompt")).toBe(PROMPT);
    expect(submission.body.get("width")).toBe("1024");
    expect(submission.body.get("height")).toBe("1024");
    expect(submission.body.has("resolution")).toBe(false);
    expect(submission.body.getAll("inputImage")).toHaveLength(1);
    expect(imageMeta((await storedRun(id))?.meta).wiroTasks).toEqual({ "1": TOKEN });
    expect(JSON.stringify(pending)).not.toContain(TOKEN);
    expect(JSON.stringify(pending)).not.toContain("cdn1.wiro.ai");
    const imageId = pending.resultImageId;
    if (!imageId) throw new Error("The run did not commit a local output");
    expect(pending.result).toMatchObject({ outputDimensions: dimensions, submission: "confirmed" });
    expect(imageGeneratorRunOutputsOf(pending)).toMatchObject([
      { index: 1, imageId, predictionId: TASK_ID, failureCode: null, recoverable: false, submission: "confirmed" },
    ]);
    const before = await readLocalImage(imageId);
    expect(before.byteLength).toBeGreaterThan(0);

    const retry = () => retryCleanup(
      apiRequest(`${RUNS}/${id}/wiro-cleanup`, { method: "POST" }),
      routeCtx({ runId: id }),
    );
    const foreign = await withAuthUser(authState, { id: otherId }, () => Promise.all([
      getRun(apiRequest(`${RUNS}/${id}`), routeCtx({ runId: id })),
      viewImage(imageId),
      retry(),
    ]));
    expect(foreign.map(({ status }) => status)).toEqual([404, 404, 404]);
    expect(provider.calls.deletions).toBe(1);

    provider.allowDeletion();
    const [output] = await db().select().from(images).where(eq(images.id, imageId)).limit(1);
    if (!output) throw new Error("The run's local output row is missing");
    expect(output).toMatchObject({ ownerId, kind: "generator_output", status: "ready" });
    const outputPath = absoluteImagePath(output);
    const renamedPath = `${outputPath}.held`;
    await fs.rename(outputPath, renamedPath);
    try {
      expect((await viewImage(imageId)).status).toBe(404);
      const unreadable = await expectJson<{ run: ImageGeneratorRun }>(await retry(), 200);
      expect(unreadable.run.wiroCleanup).toEqual({ pending: 1, held: 0 });
      expect(imageMeta((await storedRun(id))?.meta).wiroTasks).toEqual({ "1": TOKEN });
      expect(provider.calls.deletions).toBe(1);
    } finally {
      await fs.rename(renamedPath, outputPath);
    }

    const after = await expectJson<{ run: ImageGeneratorRun }>(await retry(), 200);
    expect(after.run.wiroCleanup).toEqual({ pending: 0, held: 0 });
    expect(JSON.stringify((await storedRun(id))?.meta)).not.toContain(TOKEN);
    expect(await readLocalImage(imageId)).toEqual(before);
    expect(provider.calls).toEqual({ submissions: 1, polls: 1, downloads: 1, deletions: 2 });
    expect(provider.readableBeforeDeletion).toEqual([true, true]);
  }, 20_000);

  it.each(WIRO_SEEDREAM_55_MODELS)("uses the $binding controls and reference capacity for $slug", async ({ slug, binding }) => {
    const provider = fakeWiro(await testPngBuffer());
    provider.allowDeletion();
    const bench = await expectJson<{ models: ImageModel[] }>(
      await catalog(apiRequest(CATALOG, { query: { surface: "imageGenerator" } }), routeCtx()), 200,
    );
    const model = bench.models.find((entry) => entry.slug === slug);
    if (!model) throw new Error(`Missing bench model ${slug}`);
    const capacity = binding === "standard" ? 1 : 10;
    expect(model).toMatchObject({ canGenerate: true, canEdit: true, maxReferences: capacity });
    const descriptors = model.advancedCapabilities.providerInputs.filter(({ reserved }) => !reserved);
    expect(descriptors.map(({ field }) => field)).toEqual([
      ...(binding === "standard" ? ["resolution", "aspectRatio"] : ["width", "height"]),
      "outputFormat", "background", "watermark",
    ]);

    const expectedPath = `/v1/Run/${slug.slice("wiro/".length)}`;
    const outputSettings = { outputFormat: "png", background: "auto", watermark: false };
    const defaultShape = binding === "standard"
      ? { resolution: slug.endsWith("-uncensored") ? "1.5k" : "1k", aspectRatio: "auto" }
      : { width: slug === MODEL.slug ? 1024 : 1200, height: 1024 };
    const generate = await startRun(1, { modelId: slug, inputs: { primary: [], dedicated: [] } });
    await vi.waitFor(() => expect(provider.calls.deletions).toBe(1), { timeout: 10_000 });
    expect(provider.submissions[0]).toEqual({ path: expectedPath, body: { prompt: PROMPT, ...defaultShape, ...outputSettings } });
    expect(await detail(generate)).toMatchObject({ status: "succeeded", result: { submission: "confirmed" } });

    const editShape: Record<string, string | number> = binding === "standard"
      ? { resolution: "2k", aspectRatio: "3:4" }
      : { width: 1200, height: 800 };
    const edit = await startRun(1, {
      modelId: slug,
      inputs: { primary: referenceIds.slice(0, capacity).map((imageId) => ({ imageId })), dedicated: [] },
      providerInputs: editShape,
    });
    await vi.waitFor(() => expect(provider.calls.deletions).toBe(2), { timeout: 10_000 });
    expect(await detail(edit)).toMatchObject({
      status: "succeeded",
      effectiveRequest: {
        model: { slug },
        providerRequest: { prompt: PROMPT, ...editShape, ...outputSettings, inputImage: `[${String(capacity)} images]` },
      },
    });
    const sent = provider.submissions[1];
    expect(sent?.path).toBe(expectedPath);
    if (!(sent?.body instanceof FormData)) throw new Error("Expected a multipart edit task");
    expect(sent.body.getAll("inputImage")).toHaveLength(capacity);
    expect(sent.body.getAll("inputImage").every((entry) => entry instanceof Blob)).toBe(true);
    for (const [field, value] of Object.entries({ prompt: PROMPT, ...editShape, ...outputSettings })) {
      expect(sent.body.get(field)).toBe(String(value));
    }
    expect(sent.body.has(binding === "standard" ? "width" : "resolution")).toBe(false);

    const wrongShape: Record<string, string | number> = binding === "standard" ? { width: 1024 } : { resolution: "1k" };
    const unsupported = await startRun(1, { modelId: slug, providerInputs: wrongShape });
    await vi.waitFor(async () => expect(await detail(unsupported)).toMatchObject({
      status: "failed", failureCode: imageGeneratorDiagnosticCode("provider_input_rejected"),
    }), { timeout: 10_000 });

    const tooMany = { primary: referenceIds.slice(0, capacity + 1).map((imageId) => ({ imageId })), dedicated: [] };
    if (binding === "standard") {
      const overCapacity = await startRun(1, { modelId: slug, inputs: tooMany });
      await vi.waitFor(async () => expect(await detail(overCapacity)).toMatchObject({
        status: "failed", failureCode: imageGeneratorDiagnosticCode("capacity_exceeded"),
      }), { timeout: 10_000 });
    } else {
      const overCapacity = await createRun(apiRequest(RUNS, { body: { modelId: slug, prompt: PROMPT, inputs: tooMany } }), routeCtx());
      expect(overCapacity.status).toBe(400);
      const controlInput = { width: 900, height: 900 };
      const invalidDimensions = await startRun(1, { modelId: slug, providerInputs: controlInput });
      const recordTask = vi.fn(async () => true);
      const direct = await runWiroImageModel(model, { prompt: PROMPT, controlInput }, recordTask);
      expect(direct).toMatchObject({ ok: false, error: expect.stringContaining("921,600 to 4,624,220 pixels") });
      if (direct.ok) throw new Error("Expected submission to refuse the same dimensions as preview");
      await vi.waitFor(async () => expect(await detail(invalidDimensions)).toMatchObject({
        status: "failed", failureCode: imageGeneratorDiagnosticCode("provider_input_rejected"), error: direct.error,
      }), { timeout: 10_000 });
      expect(recordTask).not.toHaveBeenCalled();
    }
    expect(provider.calls.submissions).toBe(2);
  }, 30_000);

  it.each(["invalid", "multiple"] as const)("retains Wiro files when the task's output is %s", async (output) => {
    const provider = fakeWiro(await testPngBuffer(), output);
    const id = await startRun();
    const code = imageGeneratorDiagnosticCode(output === "invalid" ? "output_store_failed" : "render_failed");
    await vi.waitFor(async () => {
      const failed = await detail(id);
      expect(failed.status).toBe("failed");
      expect(failed.resultImageId).toBeNull();
      expect(failed.wiroCleanup).toEqual({ pending: 0, held: 1 });
      expect(failed.failureCode).toBe(code);
      expect(imageGeneratorRunOutputsOf(failed)).toMatchObject([
        { index: 1, imageId: null, predictionId: TASK_ID, failureCode: code, submission: "confirmed" },
      ]);
      expect(JSON.stringify(failed)).not.toContain(TOKEN);
      expect(JSON.stringify(failed)).not.toContain(OUTPUT_URL);
    }, { timeout: 10_000 });
    const request = apiRequest(`${RUNS}/${id}/wiro-cleanup`, { method: "POST" });
    const retry = await expectJson<{ run: ImageGeneratorRun }>(await retryCleanup(request, routeCtx({ runId: id })), 200);
    expect(retry.run.wiroCleanup).toEqual({ pending: 0, held: 1 });
    expect(imageMeta((await storedRun(id))?.meta).wiroTasks).toEqual({ "1": TOKEN });
    expect(provider.receiptBeforePoll).toEqual([true]);
    expect(provider.calls).toEqual({ submissions: 1, polls: 1, downloads: output === "invalid" ? 1 : 0, deletions: 0 });
  }, 20_000);

  it("requires owner confirmation and all Wiro acknowledgements before discarding history", async () => {
    const local = await createImageAsset({ ownerId, kind: "generator_output" });
    expect((await saveOwnedImageBuffer(local.id, ownerId, await testPngBuffer()))?.status).toBe("ready");
    const before = await readLocalImage(local.id);
    const secondToken = "synthetic-second-task-token";
    const [run] = await db().insert(imageGeneratorRuns).values({
      ownerId,
      status: "running",
      modelSlug: MODEL.slug,
      prompt: "Synthetic discard fixture",
      resultImageId: local.id,
      meta: { wiroTasks: { "1": TOKEN, "2": secondToken } },
    }).returning({ id: imageGeneratorRuns.id });
    if (!run) throw new Error("Expected a synthetic run");

    const runPath = `${RUNS}/${run.id}`;
    const path = `${runPath}/discard`;
    const ctx = routeCtx({ runId: run.id });
    const discard = () => imageGeneratorApi.runs.discardFailedRun(run.id);
    const deletions: string[] = [];
    let providerRequests = 0;
    let second: "running" | "denied" | "accepted" = "running";
    vi.stubEnv("WIRO_API_KEY", KEY);
    vi.stubEnv("WIRO_SECRET", SECRET);
    vi.stubGlobal("fetch", vi.fn(async (input: string, init: RequestInit): Promise<Response> => {
      if (input === path) {
        expect(init.method).toBe("POST");
        return discardRun(apiRequest(input, { body: init.body }), ctx);
      }
      const url = new URL(input);
      expect(url.origin).toBe("https://api.wiro.ai");
      providerRequests += 1;
      const { tasktoken } = JSON.parse(String(init.body)) as { tasktoken: string };
      expect([TOKEN, secondToken]).toContain(tasktoken);
      if (url.pathname === "/v1/Task/Detail") {
        const status = tasktoken === secondToken && second === "running" ? "task_running" : "task_postprocess_end";
        return Response.json({ ...accepted, tasklist: [{ id: "123", status }] });
      }
      expect(url.pathname).toBe("/v1/Task/InputOutputDelete");
      deletions.push(tasktoken);
      return Response.json(tasktoken === secondToken && second === "denied"
        ? { result: false, errors: [secondToken] }
        : accepted);
    }));

    expect(await discard()).toMatchObject({ ok: false, error: { code: "wiro_discard_ineligible" } });
    await db().update(imageGeneratorRuns).set({ status: "failed" }).where(eq(imageGeneratorRuns.id, run.id));
    expect((await discardRun(apiRequest(path, { body: { confirmed: false } }), ctx)).status).toBe(400);
    expect(await withAuthUser(authState, { id: otherId }, discard)).toMatchObject({ ok: false, error: { status: 404 } });
    expect((await deleteRun(apiRequest(runPath, { method: "DELETE" }), ctx)).status).toBe(409);
    expect(providerRequests).toBe(0);

    expect(await discard()).toMatchObject({ ok: false, error: { code: "wiro_discard_unconfirmed" } });
    expect(deletions.splice(0)).toEqual([TOKEN]);
    expect(imageMeta((await storedRun(run.id))?.meta).wiroTasks).toEqual({ "1": TOKEN, "2": secondToken });

    second = "denied";
    const denied = await discard();
    expect(denied).toMatchObject({ ok: false, error: { code: "wiro_discard_unconfirmed" } });
    expect(JSON.stringify(denied)).not.toContain(secondToken);
    expect(deletions.splice(0).sort()).toEqual([TOKEN, secondToken].sort());
    expect((await detail(run.id)).wiroCleanup).toEqual({ pending: 0, held: 2 });
    expect(imageMeta((await storedRun(run.id))?.meta).wiroTasks).toEqual({ "1": TOKEN, "2": secondToken });

    second = "accepted";
    expect(await discard()).toEqual({ ok: true, data: { ok: true } });
    expect(deletions.sort()).toEqual([TOKEN, secondToken].sort());
    expect((await getRun(apiRequest(runPath), ctx)).status).toBe(404);
    expect(await readLocalImage(local.id)).toEqual(before);
  });
});
