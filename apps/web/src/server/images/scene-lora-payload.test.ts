import { beforeEach, describe, expect, it, vi } from "vitest";
import { imageModelProfileSchema, imageModelSchema, type ResolvedImageProfile } from "@vesper/image-system";
import { laneProbeCastSceneRender } from "@/server/test-support";

/**
 * What the scene renderer DOES with a caller-resolved LoRA: it rides every rung
 * of the attempt chain, and the row records which weights drew the picture.
 *
 * The render transport is mocked beneath the image system. Each case reads the
 * controls that made it through planning. The reserve call records the model
 * and the shot in the row's `meta`.
 *
 * Every case renders a real two-person scene over a compiled program — the
 * intimate model's slug is bound for the scene task — because a rung that
 * compiles no program is dropped from the chain and never reaches the intent at
 * all.
 */

vi.mock("../ai", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../ai")>();
  return { ...actual, isDemoMode: vi.fn(() => false), classifyImageFailure: vi.fn(() => "other") };
});
vi.mock("../db", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../db")>();
  return { ...actual, db: vi.fn() };
});
vi.mock("./assets", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./assets")>();
  return { ...actual, runImagePipeline: vi.fn() };
});
vi.mock("./models", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./models")>();
  return { ...actual, renderWithModel: vi.fn() };
});
vi.mock("@/server/log", () => ({
  log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
  logDiagnostics: vi.fn(),
}));

import { db } from "../db";
import { runImagePipeline, type ImagePipelineOptions } from "./assets";
import type { ImageRow } from "./asset-storage";
import { renderWithModel } from "./models";
import { renderResolvedScene, type RenderResolvedSceneInput } from "./scene";

const mockPipeline = vi.mocked(runImagePipeline);
const mockTransport = vi.mocked(renderWithModel);

const pipelineCalls: ImagePipelineOptions[] = [];

const binding = {
  id: "imglorqwennsfwallinclv20",
  label: "Qwen Image Edit 2511 NSFW all inclusive v2.0",
  locator: "https://civitai.com/api/download/models/3160956?type=Model&format=SafeTensor",
  scale: 1,
  promptPrefix: null,
  promptSuffix: null,
  triggerWords: [],
};

/** The intimate model paired with the lane's scene profile — what the route hands back. */
const intimateProfile: ResolvedImageProfile = {
  model: imageModelSchema.parse({
    id: "imgmdlqwen2511aaaaaaaaaa",
    slug: "qwen/qwen-image-edit-2511",
    label: "Qwen Image Edit 2511",
    canGenerate: false,
    canEdit: true,
    editKind: "instruction_edit",
    identityPreservation: "strong",
    referenceField: "image",
    referenceArity: "array",
    maxReferences: 3,
    advancedCapabilities: {
      controls: {
        loraWeights: { field: "lora_weights", type: "string" },
        loraScale: { field: "lora_scale", type: "number", minimum: 0, maximum: 4 },
      },
      knownInputFields: ["lora_weights", "lora_scale"],
    },
  }),
  profile: imageModelProfileSchema.parse({
    id: "imgprfqwen2511sceneaaaaa",
    imageModelId: "mdl-original-scene",
    key: "scene-standard",
    label: "Scene Standard",
    task: "scene",
    operation: "edit",
    promptStrategy: "instruction_edit",
  }),
};

function input(overrides: Partial<RenderResolvedSceneInput> = {}): RenderResolvedSceneInput {
  return {
    ...laneProbeCastSceneRender(),
    mode: "multi",
    profile: intimateProfile,
    linkage: { ownerId: "usr-1" },
    logResult: vi.fn(),
    ...overrides,
  };
}

/** The same request with the route's binding on it — what an intimate staged render sends. */
function loraInput(overrides: Partial<RenderResolvedSceneInput> = {}): RenderResolvedSceneInput {
  return { ...input(overrides), resolvedLora: binding };
}

beforeEach(() => {
  vi.resetAllMocks();
  pipelineCalls.length = 0;
  vi.mocked(db).mockImplementation(() => {
    const chain = {
      select: () => chain,
      from: () => chain,
      where: () => chain,
      limit: () => Promise.resolve([]),
      insert: () => chain,
      values: () => Promise.resolve([]),
      update: () => chain,
      set: () => ({ where: () => Promise.resolve([]) }),
    };
    return chain as unknown as ReturnType<typeof db>;
  });
  mockPipeline.mockImplementation(async (opts) => {
    pipelineCalls.push(opts);
    const produced = await opts.produce({ id: "img1" } as unknown as ImageRow);
    return { imageId: "img1", status: produced.ok ? "ready" : "failed" };
  });
  mockTransport.mockResolvedValue({ ok: true, image: Buffer.from("rendered") });
});

describe("a scene render carrying a resolved LoRA", () => {
  it("sends the bound weights to the intimate route's selected endpoint", async () => {
    await renderResolvedScene(loraInput());
    expect(mockTransport).toHaveBeenCalledTimes(1);
    expect(mockTransport.mock.calls[0]?.[0]).toMatchObject({
      model: { slug: intimateProfile.model.slug },
      controlInput: { lora_weights: binding.locator, lora_scale: binding.scale },
    });
  });

  it("sends the edit rung on an alternate model eligible for the saved generate profile", async () => {
    const selected: ResolvedImageProfile = {
      model: { ...intimateProfile.model, canGenerate: true, editKind: "none" },
      profile: { ...intimateProfile.profile, operation: "generate" },
    };
    await renderResolvedScene(loraInput({ profile: selected }));

    expect(mockTransport).toHaveBeenCalledTimes(1);
    expect(mockTransport.mock.calls[0]?.[0]).toMatchObject({
      model: selected.model,
      referenceRoles: ["identity", "identity"],
      dimensionFacts: { operation: "generate" },
      controlInput: { lora_weights: binding.locator },
    });
  });

  it("keeps it on the fallback rung — the chain is one model's ladder", async () => {
    mockTransport
      .mockResolvedValueOnce({ ok: false, error: "multi boom" })
      .mockResolvedValueOnce({ ok: true, image: Buffer.from("rendered") });
    await renderResolvedScene(loraInput());
    expect(mockTransport).toHaveBeenCalledTimes(2);
    expect(mockTransport.mock.calls[1]?.[0]).toMatchObject({
      model: { slug: intimateProfile.model.slug },
      controlInput: { lora_weights: binding.locator, lora_scale: binding.scale },
    });
  });

  it("records the model and the LoRA id on the row, and never the locator", async () => {
    await renderResolvedScene(loraInput());
    const meta = pipelineCalls[0]?.asset.meta;
    // `modelFor` writes `replicate/<the row's own slug>`, and the intimate
    // model's registry slug carries no `:version` pin.
    expect(meta?.model).toBe("replicate/qwen/qwen-image-edit-2511");
    expect(meta?.lora).toBe("imglorqwennsfwallinclv20");
    expect(JSON.stringify(meta)).not.toContain("civitai.com");
  });

  it("records the intimate route's own record beside the LoRA", async () => {
    await renderResolvedScene(loraInput({ intimateRoute: { lora: binding.id, reason: "anatomy_lora" } }));
    expect(pipelineCalls[0]?.asset.meta?.intimateRoute).toEqual({ lora: binding.id, reason: "anatomy_lora" });
  });
});

describe("an intimate route that sent no LoRA (#664)", () => {
  it("records the route's reason and no lora key — a listed model's reviewed render", async () => {
    // Civitai Qwen Image 2.1 draws the act itself: the row says why no weights
    // rode, rather than merely lacking a `lora` key.
    await renderResolvedScene(input({ intimateRoute: { lora: null, reason: "no_anatomy_lora_curated" } }));
    const meta = pipelineCalls[0]?.asset.meta;
    expect(meta?.intimateRoute).toEqual({ lora: null, reason: "no_anatomy_lora_curated" });
    expect(meta && "lora" in meta).toBe(false);
    expect(mockTransport).toHaveBeenCalledTimes(1);
    expect(mockTransport.mock.calls[0]?.[0].controlInput).not.toHaveProperty("lora_weights");
  });
});

describe("a scene render without one", () => {
  it("sends no LoRA weights", async () => {
    await renderResolvedScene(input());
    expect(mockTransport).toHaveBeenCalledTimes(1);
    expect(mockTransport.mock.calls[0]?.[0].controlInput).not.toHaveProperty("lora_weights");
  });

  it("writes no lora key on the row", async () => {
    await renderResolvedScene(input());
    const meta = pipelineCalls[0]?.asset.meta;
    expect(meta && "lora" in meta).toBe(false);
    expect(meta && "intimateRoute" in meta).toBe(false);
  });
});
