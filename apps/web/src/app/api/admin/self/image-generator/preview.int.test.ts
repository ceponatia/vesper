// @vitest-environment jsdom
import { createElement } from "react";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { and, eq } from "drizzle-orm";
import sharp from "sharp";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { ImageGeneratorForm } from "@/components/settings/image-generator-form";
import {
  imageGeneratorCapabilitySnapshotSchema,
  imageGeneratorDiagnosticCode,
  type ImageGeneratorCreateRunRequest,
  type ImageGeneratorRun,
} from "@/contracts/images/image-generator";
import { resetReplicateRuntimeForTesting } from "@/server/ai";
import { db, imageGeneratorRuns, imageModels } from "@/server/db";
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
  withTempDataRoot,
  type TempDataRoot,
} from "@/server/test-support";
import type { AdminImageRegistry } from "@/lib/client/api";
import { GET as readCatalog } from "../image-models/route";
import { POST as createRun } from "./runs/route";
import { GET as getRun } from "./runs/[runId]/route";

const authState = vi.hoisted(() => ({
  user: { id: "", email: "", name: "Generator preview", role: "admin" as const },
}));
vi.mock("@/server/auth", async () => (await import("@/server/test-support")).routeAuthModule(authState));

const ready = await probeIntegrationDb("Image Generator preview and submission", "image_generator_runs");
const RUNS = "/api/admin/self/image-generator/runs";
const REPLICATE_PREDICTIONS = "https://api.replicate.com/v1/predictions";
const MODEL_ID = "imgmdlgenpreviewaaaaaaaa";
const MODEL_SLUG = "synthetic/generator-preview";
const CURRENT_VERSION = "generatorpreviewcurrent";
const CAPTURED_VERSION = "generatorpreviewcaptured";

let ownerId = "";
let temp: TempDataRoot | undefined;

beforeAll(async () => {
  if (!ready) return;
  temp = await withTempDataRoot("vesper-generator-preview");
  const owner = await seedTestUser("generator-preview-admin", { role: "admin" });
  bindAuthUser(authState, owner);
  ownerId = owner.id;
  await db().insert(imageModels).values({
    id: MODEL_ID,
    slug: MODEL_SLUG,
    label: "Generator Preview Fixture",
    forImageGenerator: true,
    canGenerate: true,
    canEdit: true,
    maxReferences: 4,
    referenceField: "image_input",
    referenceArity: "array",
    referenceTransport: "data_url",
    supportedAspects: ["1:1"],
    probedVersionId: CURRENT_VERSION,
    advancedCapabilities: {
      controls: {
        guidance: { field: "cfg", type: "number" },
        seed: { field: "seed", type: "integer" },
      },
      additionalImageInputs: [
        { roleHint: "pose", binding: { field: "pose_image", arity: "single", required: false } },
      ],
      providerInputs: [
        { field: "prompt", type: "string", required: true, reserved: true },
        { field: "cfg", type: "number", required: true, reserved: true },
        { field: "style", type: "enum", required: false, enumValues: ["graphic"], reserved: false },
      ],
      knownInputFields: ["prompt", "image_input", "pose_image", "cfg", "seed", "aspect_ratio", "style"],
    },
  });
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  resetReplicateRuntimeForTesting();
});

afterAll(async () => {
  await purgeOwnerRows([ownerId]);
  if (ready) await db().delete(imageModels).where(eq(imageModels.id, MODEL_ID));
  await temp?.cleanup();
  await endTestPool();
});

async function localImage(width: number): Promise<string> {
  const asset = await createImageAsset({ ownerId, kind: "generator_output" });
  expect((await saveOwnedImageBuffer(asset.id, ownerId, await testPngBuffer(width)))?.status).toBe("ready");
  return asset.id;
}

async function runDetail(runId: string): Promise<ImageGeneratorRun> {
  const response = await getRun(apiRequest(`${RUNS}/${runId}`), routeCtx({ runId }));
  return (await expectJson<{ run: ImageGeneratorRun }>(response, 200)).run;
}

function mockFetch(handler: (url: string, init?: RequestInit) => Promise<Response>) {
  vi.stubEnv("REPLICATE_API_TOKEN", "synthetic-generator-token");
  resetReplicateRuntimeForTesting();
  const fetch = vi.fn((input: string | URL, init?: RequestInit) => handler(String(input), init));
  vi.stubGlobal("fetch", fetch);
  return fetch;
}

const sentInputSchema = z.object({
  version: z.string(),
  input: z.object({
    prompt: z.string(),
    cfg: z.number(),
    seed: z.number(),
    aspect_ratio: z.string(),
    style: z.string(),
    image_input: z.array(z.string()),
    pose_image: z.string(),
  }),
});

describe.skipIf(!ready)("Image Generator form preview and submission", () => {
  it("previews the captured endpoint, controls and references without submitting until Run is clicked", async () => {
    const registry = await expectJson<AdminImageRegistry>(
      await readCatalog(apiRequest("/api/admin/self/image-models", { query: { surface: "imageGenerator" } }), routeCtx()), 200,
    );
    const model = registry.models.find(({ id }) => id === MODEL_ID);
    if (!model) throw new Error("The Generator fixture model was not registered");
    const snapshot = imageGeneratorCapabilitySnapshotSchema.parse({ ...model, probedVersionId: CAPTURED_VERSION });
    const first = await localImage(8);
    const second = await localImage(12);
    const pose = await localImage(16);
    const inputs = { primary: [{ imageId: first }, { imageId: second }], dedicated: [{ imageId: pose, role: "pose" as const }] };
    const controls = { guidance: 4, seed: 0, aspect: "1:1" };
    const providerInputs = { style: "graphic" };
    const prompt = "A lighthouse in fog";
    const [source] = await db().insert(imageGeneratorRuns).values({
      ownerId, modelSlug: MODEL_SLUG, prompt, inputs, controls, providerInputs,
      status: "succeeded", requestedVersionId: CAPTURED_VERSION, meta: { capabilitySnapshot: snapshot },
    }).returning({ id: imageGeneratorRuns.id });
    if (!source) throw new Error("The captured run fixture was not created");

    const outputUrl = "https://replicate.delivery/synthetic-generator/output.png";
    const png = await testPngBuffer(12, 12);
    const submitted: { body: z.infer<typeof sentInputSchema>; before: ImageGeneratorRun }[] = [];
    const onCreated = vi.fn<(id: string) => void>();
    const fetch = mockFetch(async (url, init) => {
      if (url === "/api/admin/self/image-loras") return Response.json({ loras: [] });
      if (url === RUNS && init?.method === "POST") {
        return createRun(apiRequest(RUNS, { body: String(init.body) }), routeCtx());
      }
      if (url === outputUrl) return new Response(new Uint8Array(png));
      if (url !== REPLICATE_PREDICTIONS || init?.method !== "POST") throw new Error(`Unexpected request ${url}`);
      const body = sentInputSchema.parse(JSON.parse(String(init.body)));
      const [row] = await db().select({ id: imageGeneratorRuns.id }).from(imageGeneratorRuns)
        .where(and(eq(imageGeneratorRuns.ownerId, ownerId), eq(imageGeneratorRuns.sourceRunId, source.id))).limit(1);
      if (!row) throw new Error("The Generator did not record the request before submission");
      submitted.push({ body, before: await runDetail(row.id) });
      return Response.json({ id: "pred_preview_parity", status: "succeeded", version: CAPTURED_VERSION, output: outputUrl });
    });

    await act(async () => {
      render(createElement(ImageGeneratorForm, {
        models: { data: registry, loading: false, error: null, reload: vi.fn() },
        prefill: { modelSlug: MODEL_SLUG, requestedVersionId: CAPTURED_VERSION, prompt, inputs, controls, providerInputs, sourceRunId: source.id },
        onCreated,
      }));
    });

    const panel = screen.getByText("Effective request").parentElement;
    if (!panel) throw new Error("The Generator preview did not render");
    expect(within(panel).getByText(CURRENT_VERSION)).toBeTruthy();
    fireEvent.change(screen.getByLabelText("Provider version"), { target: { value: "captured" } });
    expect(within(panel).getByText(CAPTURED_VERSION)).toBeTruthy();
    expect(panel.textContent).toContain("Generator Preview Fixture (Replicate)");
    expect(panel.textContent).toContain("edit, 2 of 4 primary reference slot(s)");
    expect(panel.textContent).toContain("pose");
    expect(panel.textContent).toContain("shape 1:1");
    expect(panel.textContent).toContain("guidance 4");
    expect(panel.textContent).toContain("seed 0");
    expect(panel.textContent).toContain("style = graphic");
    expect(fetch.mock.calls.map(([url]) => String(url))).toEqual(["/api/admin/self/image-loras"]);
    expect(onCreated).not.toHaveBeenCalled();

    const runButton = screen.getByRole("button", { name: /^Run$/ });
    expect(runButton.hasAttribute("disabled")).toBe(false);
    fireEvent.click(runButton);
    await waitFor(() => expect(onCreated).toHaveBeenCalledTimes(1), { timeout: 10_000 });
    const runId = onCreated.mock.calls[0]?.[0];
    if (!runId) throw new Error("The form did not receive a run ID");
    await vi.waitFor(async () => expect((await runDetail(runId)).status).toBe("succeeded"), { timeout: 10_000 });

    expect(fetch.mock.calls.map(([url]) => String(url))).toEqual([
      "/api/admin/self/image-loras", RUNS, REPLICATE_PREDICTIONS, outputUrl,
    ]);
    expect(submitted).toHaveLength(1);
    const sent = submitted[0];
    if (!sent) throw new Error("No provider request was captured");
    expect(sent.body).toMatchObject({ version: CAPTURED_VERSION, input: { prompt, cfg: 4, seed: 0, aspect_ratio: "1:1", style: "graphic" } });
    const dataUrls = [...sent.body.input.image_input, sent.body.input.pose_image];
    expect(dataUrls).toHaveLength(3);
    for (const uri of dataUrls) expect(uri).toMatch(/^data:image\//);
    const sentWidths = await Promise.all(dataUrls.map(async (uri) =>
      (await sharp(Buffer.from(uri.slice(uri.indexOf(",") + 1), "base64")).metadata()).width,
    ));
    expect(sentWidths).toEqual([8, 12, 16]);
    expect(sent.before).toMatchObject({
      id: runId, status: "running", predictionId: null, result: null,
      effectiveRequest: {
        model: { slug: MODEL_SLUG, requestedVersionId: CAPTURED_VERSION, versionPolicy: "captured" },
        providerRequest: { prompt, cfg: 4, seed: 0, aspect_ratio: "1:1", style: "graphic", image_input: "[2 images]", pose_image: "[image]" },
        primaryInputs: [{ imageId: first, providerPosition: 1 }, { imageId: second, providerPosition: 2 }],
        dedicatedInputs: [{ imageId: pose, providerField: "pose_image" }],
      },
    });
    const settled = await runDetail(runId);
    expect(settled.effectiveRequest).toEqual(sent.before.effectiveRequest);
    expect(settled.result).toMatchObject({ submission: "confirmed", predictionId: "pred_preview_parity" });
  });

  it("keeps a refused preview separate from an unconfirmed submission", async () => {
    const privateAddress = "https://signed.example.test/reference?token=private-fixture";
    const fetch = mockFetch(async () => new Response(privateAddress, { status: 503 }));
    async function submit(body: ImageGeneratorCreateRunRequest): Promise<string> {
      return (await expectJson<{ run: ImageGeneratorRun }>(
        await createRun(apiRequest(RUNS, { body }), routeCtx()), 201,
      )).run.id;
    }
    const refused = await submit({ modelId: MODEL_ID, prompt: "Missing guidance" });
    await vi.waitFor(async () => {
      expect(await runDetail(refused)).toMatchObject({
        status: "failed", failureCode: imageGeneratorDiagnosticCode("provider_input_rejected"), predictionId: null,
        effectiveRequest: { providerRequest: { prompt: "Missing guidance" } },
        result: { spent: false, submission: "not_sent" },
      });
    }, { timeout: 10_000 });
    expect(fetch).not.toHaveBeenCalled();

    const sent = await submit({ modelId: MODEL_ID, prompt: "Lost acknowledgement", controls: { guidance: 4 } });
    await vi.waitFor(async () => {
      expect(await runDetail(sent)).toMatchObject({
        status: "failed", predictionId: null,
        effectiveRequest: { providerRequest: { prompt: "Lost acknowledgement", cfg: 4 } },
        result: { submission: "unknown", outputs: [{ submission: "unknown" }] },
      });
    }, { timeout: 10_000 });
    const detail = await runDetail(sent);
    expect(detail.result).not.toHaveProperty("spent");
    expect(detail.error).toContain("503");
    expect(JSON.stringify(detail)).not.toContain("private-fixture");
    expect(fetch.mock.calls.map(([url]) => String(url))).toEqual([REPLICATE_PREDICTIONS]);
  });
});
