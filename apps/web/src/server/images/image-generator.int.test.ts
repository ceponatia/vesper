import fs from "node:fs/promises";
import { afterAll, afterEach, beforeEach, beforeAll, describe, expect, it, vi } from "vitest";
import { resolveImageLoraArtifactLocator, type ResolvedImageAttempt } from "@vesper/image-system/server";
import type { RenderAdvisory } from "@vesper/image-system";
import { CIVITAI_QWEN_IMAGE_21_SLUG } from "@vesper/image-system/catalog";
import { and, eq, inArray } from "drizzle-orm";
import { POST as recoverOutputRoute } from "@/app/api/admin/self/image-generator/runs/[runId]/outputs/[index]/recover/route";
import { DiagnosticCollector } from "@/contracts/diagnostics";
import {
  type ImageGeneratorControls,
  type ImageGeneratorCreateRunRequest,
  imageGeneratorDiagnosticCode,
  type ImageGeneratorRun,
  type ImageGeneratorRunPurpose,
} from "@/contracts/images/image-generator";
import {
  imageGeneratorRunOutputImageIds,
  imageGeneratorRunOutputs,
  imageGeneratorRunOutputsOf,
} from "@/contracts/images/image-generator-outputs";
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
  testPngDataUrl,
  withAuthUser,
  withTempDataRoot,
  type TempDataRoot,
} from "@/server/test-support";

const authState = vi.hoisted(() => ({
  user: { id: "", email: "", name: "Generator recovery", role: "admin" as const },
}));
vi.mock("@/server/auth", async () => (await import("@/server/test-support")).routeAuthModule(authState));

// The recovery suite's own fetch replacement (#682/#686) — every other export
// of `../ai` stays real, exactly as `reference-view-recovery.int.test.ts`
// mocks this one function alongside its own module's real behavior.
vi.mock("../ai", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../ai")>();
  return { ...actual, recoverCivitaiOutput: vi.fn() };
});

import { CIVITAI_QWEN_IMAGE_21_VERSION_ID, disableSafetyChecker, recoverCivitaiOutput } from "../ai";
import { db, imageGeneratorRuns, imageLoras, imageModels, images } from "../db";
import { createImageAsset, imageMeta, readImageBytes, saveImageBuffer, type ImageKind } from "./asset-storage";
import { recoverImageGeneratorOutput } from "./image-generator-recovery";
import { setImageGeneratorRendererForTesting, type GeneratorRenderRequest } from "./image-generator-render";
import { runImageGeneratorRun } from "./image-generator-run";
import {
  claimGeneratorRun,
  createImageGeneratorRun,
  deleteImageGeneratorRun,
  deleteImageGeneratorRuns,
  deleteImageGeneratorUpload,
  deleteImageGeneratorUploads,
  getImageGeneratorRunDetail,
  listImageGeneratorUploads,
  type ImageGeneratorRunRow,
} from "./image-generator-store";
import { imagesDirectoryPath } from "./paths";
import { importAdminFilesImageReference, uploadImageGeneratorReference } from "./upload";

/**
 * The Image Generator's server half end to end against DATABASE_URL and a
 * sandboxed DATA_ROOT. The provider is replaced so the suite can exercise the run lifecycle,
 * every pre-spend refusal with its exact code, the provider-vs-storage failure
 * distinction, output cleanup, and owner scoping.
 *
 * Every refusal case asserts the settled failure code AND that the seam was
 * never reached (`captured` stays empty) — "refused before spend" is the
 * invariant, and a run that rendered anyway would pass a code-only check.
 * Registry rows are global, so this suite plants its own by id, delete-first,
 * exactly as the lab suite does.
 */

const ready = await probeIntegrationDb("image generator.int.test", "image_generator_runs");
const mockRecoverCivitaiOutput = vi.mocked(recoverCivitaiOutput);

const PINNED_MODEL_ID = "imgmdlgenpinnedaaaaaaaaa";
const UNPINNED_MODEL_ID = "imgmdlgenfloataaaaaaaaaa";
const CAPPED_MODEL_ID = "imgmdlgencappedaaaaaaaaa";
const GENERATE_ONLY_MODEL_ID = "imgmdlgentextonlyaaaaaaa";
const DEDICATED_MODEL_ID = "imgmdlgendedicatedaaaaaa";
const DISPOSABLE_MODEL_ID = "imgmdlgendisposableaaaaa";
const EDIT_ONLY_MODEL_ID = "imgmdlgeneditonlyaaaaaaa";
const ADVANCED_MODEL_ID = "imgmdlgenadvancedaaaaaaa";
const STRUCTURAL_MODEL_ID = "imgmdlgenstructuralaaaaa";
const REQUIRED_CONTROL_MODEL_ID = "imgmdlgenreqcontrolaaaaa";
const REPROBED_MODEL_ID = "imgmdlgenreprobedaaaaaaa";
const SIZE_MODEL_ID = "imgmdlgensizemodeaaaaaaa";
const FAL_MODEL_ID = "imgmdlqwenimage3aaaaaaa";
const REVIEWED_MODEL_ID = "imgmdlgenreviewedaaaaaaa";
const FIXTURE_MODEL_IDS = [
  PINNED_MODEL_ID,
  UNPINNED_MODEL_ID,
  CAPPED_MODEL_ID,
  GENERATE_ONLY_MODEL_ID,
  DEDICATED_MODEL_ID,
  DISPOSABLE_MODEL_ID,
  EDIT_ONLY_MODEL_ID,
  ADVANCED_MODEL_ID,
  STRUCTURAL_MODEL_ID,
  REQUIRED_CONTROL_MODEL_ID,
  REPROBED_MODEL_ID,
  SIZE_MODEL_ID,
  REVIEWED_MODEL_ID,
];

const PINNED_SLUG = "vesper-test/generator-pinned";
const UNPINNED_SLUG = "vesper-test/generator-floating";
const CAPPED_SLUG = "vesper-test/generator-one-reference";
const GENERATE_ONLY_SLUG = "vesper-test/generator-text-only";
const DEDICATED_SLUG = "vesper-test/generator-dedicated";
const DISPOSABLE_SLUG = "vesper-test/generator-disposable";
const EDIT_ONLY_SLUG = "vesper-test/generator-edit-only";
const ADVANCED_SLUG = "vesper-test/generator-advanced";
const STRUCTURAL_SLUG = "vesper-test/generator-structural";
const REQUIRED_CONTROL_SLUG = "vesper-test/generator-required-control";
const REPROBED_SLUG = "vesper-test/generator-reprobed";
const SIZE_SLUG = "vesper-test/generator-size-mode";
/**
 * A LoRA the library curates for SCENE renders only — deliberately not for the
 * synthetic profile's nominal `item` task. It is the exact row shape the bench
 * used to refuse.
 */
const BENCH_LORA_ID = "imglorabenchonlyaaaaaaaa";
const PINNED_VERSION = "generatorversionaaaaaaaa";
/**
 * A slug the REVIEWED table names (`nsfw-api/sdxl-pulid`), version-suffixed so
 * the row is distinct from the one migration 0104 seeds AND so the reviewed
 * lookup has a pin to strip — the bench asks under `baseImageModelSlug`, never
 * the raw slug.
 *
 * The suffix IS `PINNED_VERSION`, and it has to be: `pinnedImageModelVersion`
 * returns null when a slug pin and `probed_version_id` disagree, and the
 * Generator refuses `version_unpinned` before it reaches any reviewed gate. A
 * fixture pinned two different ways never gets as far as the behaviour under
 * test.
 */
const REVIEWED_SLUG = `nsfw-api/sdxl-pulid:${PINNED_VERSION}`;
const REPROBED_VERSION = "generatorversionbbbbbbbb";
const EXECUTED_VERSION = PINNED_VERSION;

let temp: TempDataRoot | undefined;
let ownerId = "";
let otherOwnerId = "";
/** Exactly what the renderer seam was handed, per test. */
let captured: GeneratorRenderRequest[] = [];

beforeAll(async () => {
  if (!ready) return;
  temp = await withTempDataRoot("vesper-image-generator-int");
  const owner = await seedTestUser("image-generator-int", { role: "admin" });
  ownerId = owner.id;
  bindAuthUser(authState, owner);
  otherOwnerId = (await seedTestUser("image-generator-int-b", { role: "admin" })).id;

  await db().delete(imageModels).where(inArray(imageModels.id, FIXTURE_MODEL_IDS));
  await db()
    .insert(imageModels)
    .values([
      {
        id: PINNED_MODEL_ID,
        slug: PINNED_SLUG,
        label: "Generator Pinned Fixture",
        canGenerate: true,
        canEdit: true,
        maxReferences: 4,
        // Declared shapes, so the native-versus-explicit shape cases have a
        // real enum to pick from — and something to prove is NOT sent by
        // default.
        supportedAspects: ["1:1", "3:4"],
        probedVersionId: PINNED_VERSION,
      },
      {
        // No probed version and none in the slug: nothing can say what this
        // row executes — the whole `version_unpinned` refusal.
        id: UNPINNED_MODEL_ID,
        slug: UNPINNED_SLUG,
        label: "Generator Floating Fixture",
        canGenerate: true,
        canEdit: true,
        maxReferences: 4,
      },
      {
        // ONE reference slot, so an over-selected run refuses instead of
        // silently trimming an explicit input.
        id: CAPPED_MODEL_ID,
        slug: CAPPED_SLUG,
        label: "Generator One-Reference Fixture",
        canGenerate: true,
        canEdit: true,
        maxReferences: 1,
        probedVersionId: PINNED_VERSION,
      },
      {
        // Takes no image input at all: any selected reference is an edit the
        // model cannot run.
        id: GENERATE_ONLY_MODEL_ID,
        slug: GENERATE_ONLY_SLUG,
        label: "Generator Text-Only Fixture",
        canGenerate: true,
        canEdit: false,
        maxReferences: 0,
        probedVersionId: PINNED_VERSION,
      },
      {
        // The only fixture whose probed capabilities bind a structural role to
        // its own provider field — the shape a dedicated selection requires.
        id: DEDICATED_MODEL_ID,
        slug: DEDICATED_SLUG,
        label: "Generator Dedicated-Input Fixture",
        canGenerate: true,
        canEdit: true,
        maxReferences: 4,
        probedVersionId: PINNED_VERSION,
        advancedCapabilities: {
          additionalImageInputs: [
            { roleHint: "pose", binding: { field: "pose_image", arity: "single", required: false } },
          ],
          // Declared fields but NO provider-input descriptors — the shape every
          // row registered before descriptors existed still has.
          knownInputFields: ["prompt", "pose_image", "extra_image"],
        },
      },
      {
        // Editing only — prompt-only on it exercises the GENERATE arm of
        // `operation_unsupported` (the text-only fixture owns the edit arm).
        id: EDIT_ONLY_MODEL_ID,
        slug: EDIT_ONLY_SLUG,
        label: "Generator Edit-Only Fixture",
        canGenerate: false,
        canEdit: true,
        maxReferences: 4,
        probedVersionId: PINNED_VERSION,
      },
      {
        // The one fixture the pre-spend provider-input gate can prove things
        // about: a curated-LoRA control binding, a reviewed extraInput pin,
        // and a typed/ranged descriptor for one declared provider field.
        id: ADVANCED_MODEL_ID,
        slug: ADVANCED_SLUG,
        label: "Generator Advanced-Input Fixture",
        canGenerate: true,
        canEdit: true,
        maxReferences: 4,
        probedVersionId: PINNED_VERSION,
        extraInput: { go_fast: true },
        advancedCapabilities: {
          controls: {
            loraWeights: { field: "lora_weights", type: "string" },
            loraScale: { field: "lora_scale", type: "number" },
          },
          providerInputs: [
            { field: "num_inference_steps", type: "integer", required: false, minimum: 1, maximum: 50, reserved: false },
            // Shapes the raw bag has no honest scalar spelling for. They are
            // declared and NOT reserved on purpose: the refusal must come from
            // the shape, not from someone else already owning the field.
            { field: "extra_image", type: "uri", required: false, reserved: false },
            { field: "tags", type: "array", required: false, reserved: false },
            { field: "aspect_ratio", type: "enum", required: false, enumValues: ["1:1"], reserved: true },
          ],
        },
      },
      {
        // A GENERATOR with a required structural input and no primary
        // reference binding: prompt-driven, `canEdit: false`, one required
        // `pose_image`. Before the operation rule was capability-driven this
        // model was unrunnable — without the pose the required-input gate
        // refused, and with it the operation flipped to `edit`.
        id: STRUCTURAL_MODEL_ID,
        slug: STRUCTURAL_SLUG,
        label: "Generator Structural-Input Fixture",
        canGenerate: true,
        canEdit: false,
        maxReferences: 0,
        probedVersionId: PINNED_VERSION,
        advancedCapabilities: {
          additionalImageInputs: [
            { roleHint: "pose", binding: { field: "pose_image", arity: "single", required: true } },
          ],
          providerInputs: [
            { field: "prompt", type: "string", required: true, reserved: true },
            { field: "pose_image", type: "uri", required: true, reserved: true },
          ],
        },
      },
      {
        // A version that REQUIRES a field Vesper binds as a normalized control
        // and declares no default for it. The raw bag may not fill a reserved
        // field, so only the final pass over the assembled payload can catch
        // the omission before the provider does.
        id: REQUIRED_CONTROL_MODEL_ID,
        slug: REQUIRED_CONTROL_SLUG,
        label: "Generator Required-Control Fixture",
        canGenerate: true,
        canEdit: true,
        maxReferences: 4,
        probedVersionId: PINNED_VERSION,
        advancedCapabilities: {
          controls: { guidance: { field: "cfg", type: "number" } },
          providerInputs: [
            { field: "prompt", type: "string", required: true, reserved: true },
            { field: "cfg", type: "number", required: true, reserved: true },
          ],
        },
      },
      {
        // Re-probed mid-test so a settled run's captured version stops matching
        // the registry's current pin — the whole duplicate-replay question.
        id: REPROBED_MODEL_ID,
        slug: REPROBED_SLUG,
        label: "Generator Re-probed Fixture",
        canGenerate: true,
        canEdit: true,
        maxReferences: 4,
        probedVersionId: PINNED_VERSION,
        // A seed binding, so a replay case can prove the explicit seed
        // survives rather than being refused for want of a field.
        advancedCapabilities: { controls: { seed: { field: "seed", type: "integer" } } },
      },
      {
        // A size-mode model whose declared members share one ratio — the shape
        // the largest-area tie-break would silently substitute.
        id: SIZE_MODEL_ID,
        slug: SIZE_SLUG,
        label: "Generator Size-Mode Fixture",
        canGenerate: true,
        canEdit: true,
        maxReferences: 4,
        aspectMode: "size",
        supportedAspects: ["768*1024", "1536*2048"],
        probedVersionId: PINNED_VERSION,
        // Wan's real shape: the tier and the shape list are one provider input.
        advancedCapabilities: {
          controls: { resolutionTier: { field: "size", type: "enum", enumValues: ["1K", "2K"] } },
        },
      },
      {
        // The one fixture the REVIEWED table knows: a bench run on it must send
        // Vesper's reviewed settings for the model, which now reach a run only
        // through the synthetic profile (#244). Its bindings are PuLID's own —
        // guidance on `cfg`, the custom pair on width/height — and it declares
        // the two raw fields the reviewed policy overrides, so nothing the
        // policy states is dropped for want of a field. No provider-input
        // descriptors: this fixture is about the reviewed settings, not the
        // strict payload gate.
        id: REVIEWED_MODEL_ID,
        slug: REVIEWED_SLUG,
        label: "Generator Reviewed-Model Fixture",
        canGenerate: true,
        canEdit: true,
        maxReferences: 4,
        probedVersionId: PINNED_VERSION,
        advancedCapabilities: {
          controls: {
            guidance: { field: "cfg", type: "number" },
            customWidth: { field: "width", type: "integer" },
            customHeight: { field: "height", type: "integer" },
          },
          knownInputFields: ["cfg", "face_weight", "height", "method", "prompt", "width"],
        },
      },
      {
        // Registered only to be deleted mid-test: the `model_missing` case is
        // a registration that vanished between create and run.
        id: DISPOSABLE_MODEL_ID,
        slug: DISPOSABLE_SLUG,
        label: "Generator Disposable Fixture",
        canGenerate: true,
        canEdit: true,
        maxReferences: 4,
        probedVersionId: PINNED_VERSION,
      },
    ]);

  // Mechanically perfect for the advanced fixture — right model, a scale inside
  // both bands, and a version list short enough not to pin anything — and
  // curated for `scene` alone. Planted delete-first like the model rows,
  // because the library is global too.
  await db().delete(imageLoras).where(eq(imageLoras.id, BENCH_LORA_ID));
  await db()
    .insert(imageLoras)
    .values({
      id: BENCH_LORA_ID,
      label: "Bench-only Fixture LoRA",
      locatorType: "civitai_model_version",
      locator: "1234567",
      compatibleModelSlugs: [ADVANCED_SLUG],
      compatibleVersionIds: [],
      defaultScale: 1,
      minimumScale: 0.5,
      maximumScale: 1.5,
      allowedTasks: ["scene"],
    });
});

afterAll(async () => {
  if (ready) {
    await db().delete(imageLoras).where(eq(imageLoras.id, BENCH_LORA_ID));
    await db().delete(imageModels).where(inArray(imageModels.id, FIXTURE_MODEL_IDS));
  }
  await temp?.cleanup();
  await purgeOwnerRows([ownerId, otherOwnerId]);
  await endTestPool();
});

beforeEach(() => {
  captured = [];
  mockRecoverCivitaiOutput.mockReset();
});

afterEach(async () => {
  setImageGeneratorRendererForTesting(null);
  if (!ready) return;
  // Both owners: the batch-delete case below plants a row under the second one,
  // and a survivor left behind would be a fixture the next test never asked for.
  await db().delete(imageGeneratorRuns).where(inArray(imageGeneratorRuns.ownerId, [ownerId, otherOwnerId]));
  await db().delete(images).where(inArray(images.ownerId, [ownerId, otherOwnerId]));
});

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

/** A ready image row with real bytes on the sandboxed data root. */
async function seedReadyImage(kind: ImageKind = "avatar"): Promise<string> {
  const asset = await createImageAsset({ ownerId, kind, prompt: "generator source fixture" });
  const saved = await saveImageBuffer(asset.id, await testPngBuffer());
  expect(saved?.status).toBe("ready");
  return asset.id;
}

/** A renderer that succeeds, recording what it was handed. */
function stubSuccessfulRenderer(): void {
  setImageGeneratorRendererForTesting(async (request) => {
    captured.push(request);
    return {
      ok: true,
      image: await testPngBuffer(),
      predictionId: "pred_generator_1",
      executedVersionId: EXECUTED_VERSION,
      attempt: {
        shape: null,
        modelId: PINNED_MODEL_ID,
        modelSlug: PINNED_SLUG,
        profileId: "image-generator/run",
        task: "item",
        promptStrategy: "text_to_image_description",
        requestedVersionId: PINNED_VERSION,
        seed: null,
        appliedControls: {},
        droppedControls: [],
        sentReferenceRoles: [],
        predictionId: "pred_generator_1",
        executedVersionId: EXECUTED_VERSION,
      },
    };
  });
}

async function createRun(
  overrides: Partial<ImageGeneratorCreateRunRequest> = {},
): Promise<{ id: string; sink: DiagnosticCollector }> {
  const sink = new DiagnosticCollector();
  const request: ImageGeneratorCreateRunRequest = {
    modelId: PINNED_MODEL_ID,
    prompt: "A red lighthouse on a granite point, storm light.",
    ...overrides,
  };
  const created = await createImageGeneratorRun({ ownerId, request, sink });
  if (!created.ok) throw new Error(`unexpected create refusal: ${created.refusal.code}`);
  return { id: created.run.id, sink };
}

async function storedRow(runId: string): Promise<ImageGeneratorRunRow | undefined> {
  const [row] = await db().select().from(imageGeneratorRuns).where(eq(imageGeneratorRuns.id, runId)).limit(1);
  return row;
}

function codes(sink: DiagnosticCollector): string[] {
  return sink.items.map((item) => item.code);
}

// ---------------------------------------------------------------------------
// Happy paths
// ---------------------------------------------------------------------------

describe.skipIf(!ready)("image generator runs", () => {
  it("renders prompt-only, records provenance, and stores a hidden generator output", async () => {
    stubSuccessfulRenderer();
    const { id, sink } = await createRun();

    const payload = await runImageGeneratorRun(id, ownerId, sink);
    expect(payload.status).toBe("succeeded");
    expect(payload.providerOutcome).toBe(true);

    const run = await getImageGeneratorRunDetail(id, ownerId, sink);
    expect(run?.status).toBe("succeeded");
    expect(run?.failureCode).toBeNull();
    expect(run?.requestedVersionId).toBe(PINNED_VERSION);
    expect(run?.executedVersionId).toBe(EXECUTED_VERSION);
    expect(run?.predictionId).toBe("pred_generator_1");
    // The admin's prompt is the whole positive prompt; a prompt-only run on an
    // unreviewed fixture model crosses only the shared boundary, unchanged.
    expect(run?.finalPrompt).toBe(run?.prompt);
    expect(run?.attempt).not.toBeNull();

    // The pin travels INSIDE the intent — the seam has no version parameter.
    const request = captured[0];
    expect(request?.mode).toBe("intent");
    expect(request?.intent.versionId).toBe(PINNED_VERSION);
    expect(request?.intent.references).toHaveLength(0);
    expect(request?.intent.profile.profile.promptStrategy).toBe("text_to_image_description");

    const outputId = run?.resultImageId ?? "";
    const [output] = await db().select().from(images).where(eq(images.id, outputId)).limit(1);
    expect(output?.kind).toBe("generator_output");
    expect(output?.status).toBe("ready");
    expect(imageMeta(output?.meta).hidden).toBe(true);
    expect(imageMeta(output?.meta).imageGeneratorRunId).toBe(id);
    // No entity or chat association — bench evidence, not a library asset.
    expect(output?.entityId).toBeNull();
    expect(output?.chatId).toBeNull();
  });

  it("records advisory annotations on both the run's own meta and the output image row (#249 correction rounds 1-2)", async () => {
    // The Generator builds its own meta shape rather than calling
    // `renderAttemptMeta` — this proves `image-generator-settle.ts` threads
    // `representative.advisories` into it the same way every other lane
    // threads them through `renderAttemptMeta`'s second argument.
    // Typed as the producer's own union rather than frozen `as const`: the
    // renderer result wants a mutable `offers` array, which a readonly tuple
    // is not.
    const advisory: RenderAdvisory = {
      version: 1,
      code: "blank_output",
      level: "advisory",
      reason: "flat fill",
      evidence: { grayVariance: 0, laplacianVariance: 0, measuredWidth: 8, measuredHeight: 12 },
      offers: ["retry_same", "new_variation"],
    };
    setImageGeneratorRendererForTesting(async (request) => {
      captured.push(request);
      return {
        ok: true,
        image: await testPngBuffer(),
        predictionId: "pred_generator_1",
        executedVersionId: EXECUTED_VERSION,
        attempt: {
          shape: null,
          modelId: PINNED_MODEL_ID,
          modelSlug: PINNED_SLUG,
          profileId: "image-generator/run",
          task: "item",
          promptStrategy: "text_to_image_description",
          requestedVersionId: PINNED_VERSION,
          seed: null,
          appliedControls: {},
          droppedControls: [],
          sentReferenceRoles: [],
          predictionId: "pred_generator_1",
          executedVersionId: EXECUTED_VERSION,
        },
        advisories: [advisory],
      };
    });
    const { id, sink } = await createRun();
    const payload = await runImageGeneratorRun(id, ownerId, sink);
    expect(payload.status).toBe("succeeded");

    const row = await storedRow(id);
    expect(imageMeta(row?.meta).advisories).toEqual([advisory]);

    // The OUTPUT IMAGE row carries its own copy too (#249 correction round
    // 2) — the run's meta above is a second, independent record, not the
    // source of truth for the summary route or a lightbox fed from the row.
    const run = await getImageGeneratorRunDetail(id, ownerId, sink);
    const outputId = run?.resultImageId ?? "";
    const [output] = await db().select().from(images).where(eq(images.id, outputId)).limit(1);
    expect(imageMeta(output?.meta).advisories).toEqual([advisory]);
  });

  it("sends a primary reference under the neutral role, with purpose as provenance only", async () => {
    stubSuccessfulRenderer();
    const sourceId = await seedReadyImage();
    const { id, sink } = await createRun({
      inputs: { primary: [{ imageId: sourceId, purpose: "identity" }], dedicated: [] },
    });

    const payload = await runImageGeneratorRun(id, ownerId, sink);
    expect(payload.status).toBe("succeeded");

    // The purpose never routes: the planner sees `reference`, in caller order.
    const request = captured[0];
    expect(request?.intent.references.map((reference) => reference.role)).toEqual(["reference"]);
    expect(request?.intent.references[0]?.required).toBe(true);
    expect(request?.intent.profile.profile.promptStrategy).toBe("instruction_edit");

    // The stored record keeps the purpose the admin chose.
    const run = await getImageGeneratorRunDetail(id, ownerId, sink);
    expect(run?.inputs.primary[0]?.purpose).toBe("identity");
  });

  it("routes a dedicated input by its structural role when the version binds one", async () => {
    stubSuccessfulRenderer();
    const sourceId = await seedReadyImage();
    const poseId = await seedReadyImage("scene");
    const { id, sink } = await createRun({
      modelId: DEDICATED_MODEL_ID,
      inputs: { primary: [{ imageId: sourceId }], dedicated: [{ role: "pose", imageId: poseId }] },
    });

    const payload = await runImageGeneratorRun(id, ownerId, sink);
    expect(payload.status).toBe("succeeded");
    expect(captured[0]?.intent.references.map((reference) => reference.role)).toEqual(["reference", "pose"]);

    // The settled row ends with BOTH meta records: the pre-spend outcome
    // (written before the seam) and the attempt (written by the settle). The
    // settle merges over the row carrying the outcome write — settling from
    // the pre-write row object would erase `outcome` on every rendered run.
    const row = await storedRow(id);
    expect(imageMeta(row?.meta)).toMatchObject({
      outcome: { sentRoles: ["reference"], dedicatedFields: ["pose_image"], renumbered: false },
      attempt: { predictionId: "pred_generator_1" },
    });
  });
});

// ---------------------------------------------------------------------------
// Bench execution: the context and the budgets that are the Generator's alone
// ---------------------------------------------------------------------------

/**
 * The two facts that make the Generator a BENCH rather than a production lane
 * borrowing production's rules, both of them app wiring that no package test
 * can reach: which execution context this runner resolves a LoRA under, and
 * that the intent it builds carries an execution policy at all.
 */
describe.skipIf(!ready)("image generator bench execution", () => {
  it("runs a LoRA the library curates for another task, because the bench serves no task", async () => {
    // Falsified against the pre-adapter runner, which passed the synthetic
    // profile's nominal `item` task and settled `image_lora.incompatible` — a
    // mechanically perfect LoRA refused for breaking a curation rule about a
    // lane the bench is not in. The row below is still curated for `scene`
    // only; what changed is that `generator_bench` asks no task question.
    stubSuccessfulRenderer();
    const { id, sink } = await createRun({
      modelId: ADVANCED_MODEL_ID,
      controls: { lora: { id: BENCH_LORA_ID } },
    });

    const payload = await runImageGeneratorRun(id, ownerId, sink);

    expect(payload.status).toBe("succeeded");
    const run = await getImageGeneratorRunDetail(id, ownerId, sink);
    expect(run?.failureCode).toBeNull();
    // Resolved, not merely un-refused: the weights the payload will carry are
    // the row's, at the row's curated default strength.
    expect(captured[0]?.intent.resolvedLora).toMatchObject({ id: BENCH_LORA_ID, scale: 1 });
  });

  it("records every provider attempt beside the run's own record, final attempt in the column", async () => {
    // A cold-start abort followed by a successful retry. Without this the row
    // would show one prediction and no sign that the queue killed the first —
    // the exact confusion the two-phase budget exists to end, and a passthrough
    // that is silently droppable at four separate hops.
    setImageGeneratorRendererForTesting(async (request) => {
      captured.push(request);
      return {
        ok: true,
        image: await testPngBuffer(),
        predictionId: "pred_generator_retry",
        executedVersionId: EXECUTED_VERSION,
        attempts: [
          { predictionId: "pred_generator_queued", outcome: "startup_timeout", queuedMs: 480_000 },
          { predictionId: "pred_generator_retry", outcome: "succeeded", queuedMs: 12_000, renderMs: 41_000 },
        ],
      };
    });
    const { id, sink } = await createRun();

    const payload = await runImageGeneratorRun(id, ownerId, sink);
    expect(payload.status).toBe("succeeded");

    // The bench asked to be watched in two phases; without a policy on the
    // intent the transport reports no attempts at all and a queued render is
    // aborted at the single budget, which is the defect Stage 2 fixed.
    expect(captured[0]?.intent.executionPolicy).toBeDefined();

    const run = await getImageGeneratorRunDetail(id, ownerId, sink);
    expect(run?.providerAttempts).toEqual([
      { predictionId: "pred_generator_queued", outcome: "startup_timeout", queuedMs: 480_000 },
      { predictionId: "pred_generator_retry", outcome: "succeeded", queuedMs: 12_000, renderMs: 41_000 },
    ]);
    // The provenance column keeps describing the FINAL attempt, so every reader
    // that predates the history reads exactly what it always did.
    expect(run?.predictionId).toBe("pred_generator_retry");
  });
});

// ---------------------------------------------------------------------------
// Pre-spend refusals — each settles its exact code and never reaches the seam
// ---------------------------------------------------------------------------

describe.skipIf(!ready)("image generator pre-spend refusals", () => {
  it("refuses a newly requested model disabled for the Image Generator", async () => {
    await db().update(imageModels).set({ forImageGenerator: false }).where(eq(imageModels.id, PINNED_MODEL_ID));
    try {
      const sink = new DiagnosticCollector();
      const created = await createImageGeneratorRun({
        ownerId,
        request: { modelId: PINNED_MODEL_ID, prompt: "a model the operator disabled" },
        sink,
      });

      expect(created).toEqual({
        ok: false,
        refusal: { code: "model_disabled", message: `${PINNED_SLUG} is disabled for Image Generator` },
      });
      expect(codes(sink)).toContain(imageGeneratorDiagnosticCode("model_disabled"));
      expect(captured).toHaveLength(0);
    } finally {
      await db().update(imageModels).set({ forImageGenerator: true }).where(eq(imageModels.id, PINNED_MODEL_ID));
    }
  });

  it("settles a queued run when its model is disabled before provider spend", async () => {
    stubSuccessfulRenderer();
    const { id, sink } = await createRun();
    await db().update(imageModels).set({ forImageGenerator: false }).where(eq(imageModels.id, PINNED_MODEL_ID));
    try {
      const payload = await runImageGeneratorRun(id, ownerId, sink);
      const row = await storedRow(id);

      expect(payload.providerOutcome).toBeNull();
      expect(row?.status).toBe("failed");
      expect(row?.failureCode).toBe(imageGeneratorDiagnosticCode("model_disabled"));
      expect(codes(sink)).toContain(imageGeneratorDiagnosticCode("model_disabled"));
      expect(captured).toHaveLength(0);
    } finally {
      await db().update(imageModels).set({ forImageGenerator: true }).where(eq(imageModels.id, PINNED_MODEL_ID));
    }
  });

  it("refuses a model whose registration vanished after create", async () => {
    stubSuccessfulRenderer();
    const { id, sink } = await createRun({ modelId: DISPOSABLE_MODEL_ID });
    await db().delete(imageModels).where(eq(imageModels.id, DISPOSABLE_MODEL_ID));

    const payload = await runImageGeneratorRun(id, ownerId, sink);

    expect(payload.providerOutcome).toBeNull();
    const row = await storedRow(id);
    expect(row?.status).toBe("failed");
    expect(row?.failureCode).toBe(imageGeneratorDiagnosticCode("model_missing"));
    expect(captured).toHaveLength(0);
  });

  it("refuses a model with no exact provider version to pin", async () => {
    stubSuccessfulRenderer();
    const { id, sink } = await createRun({ modelId: UNPINNED_MODEL_ID });

    const payload = await runImageGeneratorRun(id, ownerId, sink);

    expect(payload.providerOutcome).toBeNull();
    const row = await storedRow(id);
    expect(row?.failureCode).toBe(imageGeneratorDiagnosticCode("version_unpinned"));
    expect(codes(sink)).toContain(imageGeneratorDiagnosticCode("version_unpinned"));
    expect(captured).toHaveLength(0);
  });

  it("refuses references on a model that takes no image input", async () => {
    stubSuccessfulRenderer();
    const sourceId = await seedReadyImage();
    const { id, sink } = await createRun({
      modelId: GENERATE_ONLY_MODEL_ID,
      inputs: { primary: [{ imageId: sourceId }], dedicated: [] },
    });

    await runImageGeneratorRun(id, ownerId, sink);

    const row = await storedRow(id);
    expect(row?.failureCode).toBe(imageGeneratorDiagnosticCode("operation_unsupported"));
    expect(captured).toHaveLength(0);
  });

  it("refuses prompt-only on a model that cannot generate from text", async () => {
    stubSuccessfulRenderer();
    const { id, sink } = await createRun({ modelId: EDIT_ONLY_MODEL_ID });

    await runImageGeneratorRun(id, ownerId, sink);

    const row = await storedRow(id);
    expect(row?.status).toBe("failed");
    expect(row?.failureCode).toBe(imageGeneratorDiagnosticCode("operation_unsupported"));
    expect(captured).toHaveLength(0);
  });

  it("refuses an unreadable input image, with the pin already on the record", async () => {
    stubSuccessfulRenderer();
    const { id, sink } = await createRun({
      inputs: { primary: [{ imageId: "imgnotarealimageaaaaaaaa" }], dedicated: [] },
    });

    await runImageGeneratorRun(id, ownerId, sink);

    const row = await storedRow(id);
    expect(row?.failureCode).toBe(imageGeneratorDiagnosticCode("input_missing"));
    // Resolved and persisted BEFORE the read, so the failed attempt still says
    // what weights it asked for.
    expect(row?.requestedVersionId).toBe(PINNED_VERSION);
    expect(captured).toHaveLength(0);
  });

  it("refuses stored inputs that no longer parse — fail closed, both halves recorded", async () => {
    stubSuccessfulRenderer();
    const { id, sink } = await createRun();
    // A malformed selection reaches the runner exactly as a bad deploy would
    // leave it. Degrading to "no inputs" would run prompt-only as if the admin
    // selected nothing — the positive-claim fallback resilience forbids.
    await db()
      .update(imageGeneratorRuns)
      .set({ inputs: { primary: [{ imageId: 42 }] } })
      .where(eq(imageGeneratorRuns.id, id));

    await runImageGeneratorRun(id, ownerId, sink);

    const row = await storedRow(id);
    expect(row?.failureCode).toBe(imageGeneratorDiagnosticCode("input_missing"));
    expect(codes(sink)).toContain("parse.boundary_failed");
    expect(codes(sink)).toContain(imageGeneratorDiagnosticCode("input_missing"));
    expect(captured).toHaveLength(0);
  });

  it("refuses explicit references beyond the model's capacity — never a trim", async () => {
    stubSuccessfulRenderer();
    const first = await seedReadyImage();
    const second = await seedReadyImage();
    const { id, sink } = await createRun({
      modelId: CAPPED_MODEL_ID,
      inputs: { primary: [{ imageId: first }, { imageId: second }], dedicated: [] },
    });

    await runImageGeneratorRun(id, ownerId, sink);

    const row = await storedRow(id);
    expect(row?.failureCode).toBe(imageGeneratorDiagnosticCode("capacity_exceeded"));
    expect(captured).toHaveLength(0);
  });

  it("refuses a dedicated role the version binds no field for — no numbered fallback", async () => {
    stubSuccessfulRenderer();
    const poseId = await seedReadyImage("scene");
    const { id, sink } = await createRun({
      inputs: { primary: [], dedicated: [{ role: "pose", imageId: poseId }] },
    });

    await runImageGeneratorRun(id, ownerId, sink);

    const row = await storedRow(id);
    expect(row?.failureCode).toBe(imageGeneratorDiagnosticCode("dedicated_input_unbound"));
    expect(captured).toHaveLength(0);
  });

  it("refuses an explicit control the version cannot represent", async () => {
    stubSuccessfulRenderer();
    const { id, sink } = await createRun({ controls: { steps: 30 } });

    await runImageGeneratorRun(id, ownerId, sink);

    const row = await storedRow(id);
    expect(row?.failureCode).toBe(imageGeneratorDiagnosticCode("control_refused"));
    expect(captured).toHaveLength(0);
  });

  it("refuses an advanced provider value against an empty known-fields list — fail closed", async () => {
    stubSuccessfulRenderer();
    const { id, sink } = await createRun({ providerInputs: { magic_knob: 1 } });

    await runImageGeneratorRun(id, ownerId, sink);

    const row = await storedRow(id);
    expect(row?.failureCode).toBe(imageGeneratorDiagnosticCode("provider_input_rejected"));
    expect(captured).toHaveLength(0);
  });

  // The pre-spend gate over the raw bag: a key another path owns, or a value
  // the probed descriptor can prove wrong, refuses with the OWNING layer's
  // message — the error text is asserted because the generic unknown-field
  // fallback above settles the same code, and the transport writes the bag
  // LAST, so a collision it let through would silently overwrite the admin's
  // own dedicated image, a curated-LoRA selection, or a reviewed pin.
  const ownedBagCases: {
    rejects: string;
    modelId: string;
    providerInputs: Record<string, string | number | boolean>;
    detail: string;
  }[] = [
    {
      rejects: "a dedicated image-input field",
      modelId: DEDICATED_MODEL_ID,
      providerInputs: { pose_image: "x" },
      detail: "dedicated image input",
    },
    {
      rejects: "a reviewed extraInput pin",
      modelId: ADVANCED_MODEL_ID,
      providerInputs: { go_fast: false },
      detail: "pinned by the model's reviewed configuration",
    },
    {
      rejects: "a curated-LoRA control binding",
      modelId: ADVANCED_MODEL_ID,
      providerInputs: { lora_weights: "https://example.com/weights.safetensors" },
      detail: "curated LoRA library",
    },
    {
      rejects: "a descriptor type violation",
      modelId: ADVANCED_MODEL_ID,
      providerInputs: { num_inference_steps: "thirty" },
      detail: "expects an integer",
    },
    {
      rejects: "a descriptor range violation",
      modelId: ADVANCED_MODEL_ID,
      providerInputs: { num_inference_steps: 200 },
      detail: "must be at most 50",
    },
    {
      // A direct admin API caller typing an address into a URI field: the
      // owner-scoped picker is the only path to an image, and the server —
      // not the form's editor filter — is what enforces that.
      rejects: "an arbitrary address in a URI field",
      modelId: ADVANCED_MODEL_ID,
      providerInputs: { extra_image: "https://elsewhere.invalid/face.png" },
      detail: "takes an image address",
    },
    {
      rejects: "a scalar in a list field",
      modelId: ADVANCED_MODEL_ID,
      providerInputs: { tags: "portrait" },
      detail: "takes a list",
    },
    {
      rejects: "a render-owned reserved field",
      modelId: ADVANCED_MODEL_ID,
      providerInputs: { aspect_ratio: "1:1" },
      detail: "owned by the render path",
    },
  ];
  it.each(ownedBagCases)("refuses a provider value the pre-spend gate owns: $rejects", async ({ modelId, providerInputs, detail }) => {
    stubSuccessfulRenderer();
    const { id, sink } = await createRun({ modelId, providerInputs });

    await runImageGeneratorRun(id, ownerId, sink);

    const row = await storedRow(id);
    expect(row?.status).toBe("failed");
    expect(row?.failureCode).toBe(imageGeneratorDiagnosticCode("provider_input_rejected"));
    expect(row?.error).toContain(detail);
    expect(captured).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------------
// Provider failure vs local persistence failure
// ---------------------------------------------------------------------------

describe.skipIf(!ready)("image generator render settlement", () => {
  it("settles a provider failure with the classifier's reading and a failed-lane report", async () => {
    setImageGeneratorRendererForTesting((request) => {
      captured.push(request);
      return Promise.resolve({ ok: false, error: "replicate 503: service unavailable", predictionId: "pred_gen_dead" });
    });
    const { id, sink } = await createRun();

    const payload = await runImageGeneratorRun(id, ownerId, sink);

    // Evidence about the upstream: the seam was reached and answered badly.
    expect(payload.providerOutcome).toBe(false);
    const row = await storedRow(id);
    expect(row?.status).toBe("failed");
    expect(row?.failureCode).toBe(imageGeneratorDiagnosticCode("render_failed"));
    expect(row?.error).toContain("503");
    expect(row?.predictionId).toBe("pred_gen_dead");
    // The compiled prompt was recorded BEFORE the spend.
    expect(row?.finalPrompt).not.toBeNull();
    // And so was the plan outcome: the failure settle merges its classifier
    // reading over the stored bag, so `outcome` survives beside `renderFailure`
    // instead of being erased by the settle's own meta write.
    const meta = imageMeta(row?.meta);
    expect(meta).toMatchObject({ outcome: { sentRoles: [], dedicatedFields: [], renumbered: false } });
    expect(meta.renderFailure).toBeDefined();
  });

  it("keeps a local write failure off the provider's record", async () => {
    setImageGeneratorRendererForTesting((request) => {
      captured.push(request);
      // The provider "answered" with bytes storage cannot decode — the write
      // fails after a genuinely successful render.
      return Promise.resolve({ ok: true, image: Buffer.from("not an image"), predictionId: "pred_gen_store" });
    });
    const { id, sink } = await createRun();

    const payload = await runImageGeneratorRun(id, ownerId, sink);

    // The provider rendered; OUR disk did not take it.
    expect(payload.providerOutcome).toBe(true);
    const row = await storedRow(id);
    expect(row?.failureCode).toBe(imageGeneratorDiagnosticCode("output_store_failed"));
    expect(row?.resultImageId).toBeNull();
    // The pending asset row was reclaimed — no hidden straggler survives.
    const strays = await db().select({ id: images.id }).from(images).where(eq(images.ownerId, ownerId));
    expect(strays).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------------
// Structural inputs, shape, and the pre-spend payload gate
// ---------------------------------------------------------------------------

describe.skipIf(!ready)("image generator structural-input models", () => {
  it("refuses a required structural input before spend when none was selected", async () => {
    // The planner owns this refusal, so its code travels verbatim — the
    // Generator never restates another layer's vocabulary.
    stubSuccessfulRenderer();
    const { id, sink } = await createRun({ modelId: STRUCTURAL_MODEL_ID });

    const payload = await runImageGeneratorRun(id, ownerId, sink);

    expect(payload.status).toBe("failed");
    expect((await storedRow(id))?.failureCode).toBe("image_profile.required_control_input_missing");
    expect(payload.providerOutcome).toBeNull();
    expect(captured).toHaveLength(0);
  });

  it("runs a dedicated-only model as GENERATION and routes the image to its probed field", async () => {
    // The bug this kills: "any selected image means edit", which made a
    // prompt-driven model with a required `pose_image` and `canEdit: false`
    // impossible to execute at all. The provider field is never spelled in
    // application code — it comes from the fixture's own capability record.
    stubSuccessfulRenderer();
    const poseId = await seedReadyImage("lab_output");
    const { id, sink } = await createRun({
      modelId: STRUCTURAL_MODEL_ID,
      inputs: { primary: [], dedicated: [{ role: "pose", imageId: poseId }] },
    });

    const payload = await runImageGeneratorRun(id, ownerId, sink);

    expect(payload.status).toBe("succeeded");
    const request = captured.at(0);
    expect(request?.intent.profile.profile.operation).toBe("generate");
    expect(request?.intent.references.map((reference) => reference.role)).toEqual(["pose"]);
    const meta = imageMeta((await storedRow(id))?.meta);
    expect(meta["outcome"]).toMatchObject({ sentRoles: [], dedicatedFields: ["pose_image"] });
    expect(meta["effectiveRequest"]).toMatchObject({
      dedicatedInputs: [{ imageId: poseId, role: "pose", providerField: "pose_image" }],
    });
  });
});

describe.skipIf(!ready)("image generator output shape", () => {
  it("asks for the model's own shape by default and records that nothing was cropped", async () => {
    // Falsified against the pre-policy runner, which named Vesper's 3:4
    // production target on every raw run — choosing a provider bucket the
    // admin never picked and cropping the answer to reach it.
    stubSuccessfulRenderer();
    const { id, sink } = await createRun();

    await runImageGeneratorRun(id, ownerId, sink);

    expect(captured.at(0)?.intent.target?.aspectRatio).toBeNull();
    expect(imageMeta((await storedRow(id))?.meta)["effectiveRequest"]).toMatchObject({
      shape: { mode: "provider_default", field: null, value: null },
      postprocess: { cropTarget: null },
    });
  });

  it("maps an explicitly chosen shape through the version's own enum", async () => {
    stubSuccessfulRenderer();
    const { id, sink } = await createRun({ controls: { aspect: "1:1" } });

    await runImageGeneratorRun(id, ownerId, sink);

    expect(captured.at(0)?.intent.target?.aspectRatio).toBe(1);
    expect(imageMeta((await storedRow(id))?.meta)["effectiveRequest"]).toMatchObject({
      shape: { mode: "explicit", requestedAspect: "1:1", field: "aspect_ratio", value: "1:1" },
    });
  });

  it("refuses a retired Fal model before creating a generator run", async () => {
    stubSuccessfulRenderer();
    const sink = new DiagnosticCollector();
    const created = await createImageGeneratorRun({
      ownerId,
      sink,
      request: {
        modelId: FAL_MODEL_ID,
        prompt: "A red lighthouse on a granite point, storm light.",
      },
    });

    expect(created).toEqual({
      ok: false,
      refusal: { code: "model_missing", message: "no registered image model matches that id" },
    });
    expect(codes(sink)).toContain("image_generator.model_missing");
    expect(captured).toHaveLength(0);
  });

  it("refuses a resolution tier on a model whose shape list IS its size list", async () => {
    // Falsified against the version that let the tier through: it mapped onto
    // the reserved `size` key, was filtered out of the payload, and surfaced as
    // `provider_input_rejected` naming a provider field the operator can
    // neither see nor set.
    stubSuccessfulRenderer();
    const { id, sink } = await createRun({ modelId: SIZE_MODEL_ID, controls: { resolution: "2K" } });

    await runImageGeneratorRun(id, ownerId, sink);

    const row = await storedRow(id);
    expect(row?.failureCode).toBe(imageGeneratorDiagnosticCode("control_refused"));
    expect(row?.error).toContain("output shape");
    expect(captured).toHaveLength(0);
  });

  it("refuses when the chosen shape resolves to a different declared member", async () => {
    // Several members can share one ratio (Wan's three 3:4 sizes), and the
    // largest-area tie-break would answer a request for one with another.
    // Production wants that resolution; a bench must not have its explicit
    // pick replaced.
    stubSuccessfulRenderer();
    const { id, sink } = await createRun({ modelId: SIZE_MODEL_ID, controls: { aspect: "768*1024" } });

    await runImageGeneratorRun(id, ownerId, sink);

    const row = await storedRow(id);
    expect(row?.failureCode).toBe(imageGeneratorDiagnosticCode("control_refused"));
    expect(row?.error).toContain("1536*2048");
    expect(captured).toHaveLength(0);
  });

  it("refuses a shape the active version no longer offers rather than picking the nearest", async () => {
    stubSuccessfulRenderer();
    const { id, sink } = await createRun({ controls: { aspect: "21:9" } });

    await runImageGeneratorRun(id, ownerId, sink);

    expect((await storedRow(id))?.failureCode).toBe(imageGeneratorDiagnosticCode("control_refused"));
    expect(captured).toHaveLength(0);
  });
});

describe.skipIf(!ready)("image generator pre-spend payload gate", () => {
  it("refuses an empty prompt on a version whose schema requires one", async () => {
    // Prompt requiredness is a capability fact, so the contract accepts an
    // empty prompt and the version decides. A record with no prompt descriptor
    // says nothing, and silence is refused rather than guessed at.
    stubSuccessfulRenderer();
    const { id, sink } = await createRun({ modelId: STRUCTURAL_MODEL_ID, prompt: "" });

    await runImageGeneratorRun(id, ownerId, sink);

    const row = await storedRow(id);
    expect(row?.failureCode).toBe(imageGeneratorDiagnosticCode("prompt_required"));
    expect(captured).toHaveLength(0);
  });

  it("refuses any advanced value on a model with no probed provider-input descriptors", async () => {
    // `knownInputFields` lists every declared property, URI inputs included, so
    // accepting the bag on a descriptor-less record would let a direct API
    // caller hand the provider an arbitrary address. The form shows no advanced
    // editor on such a row, so this closes the API path only.
    stubSuccessfulRenderer();
    const { id, sink } = await createRun({
      modelId: DEDICATED_MODEL_ID,
      providerInputs: { extra_image: "https://elsewhere.invalid/face.png" },
    });

    await runImageGeneratorRun(id, ownerId, sink);

    const row = await storedRow(id);
    expect(row?.failureCode).toBe(imageGeneratorDiagnosticCode("provider_input_rejected"));
    expect(row?.error).toContain("re-probe");
    expect(captured).toHaveLength(0);
  });

  it("refuses a required provider field bound to a normalized control the run left unset", async () => {
    // The raw bag may not fill a reserved field, so this omission is invisible
    // to every earlier check — without the final pass the provider is the
    // first to notice, after the money.
    stubSuccessfulRenderer();
    const { id, sink } = await createRun({ modelId: REQUIRED_CONTROL_MODEL_ID });

    const payload = await runImageGeneratorRun(id, ownerId, sink);

    expect(payload.status).toBe("failed");
    const row = await storedRow(id);
    expect(row?.failureCode).toBe(imageGeneratorDiagnosticCode("provider_input_rejected"));
    expect(row?.error).toContain("cfg");
    expect(payload.providerOutcome).toBeNull();
    expect(captured).toHaveLength(0);
  });

  it("runs once the normalized control fills that field, and records the field it filled", async () => {
    // The same fixture from the other side — and the provenance answer the
    // whole snapshot exists for: a row saying "guidance 4" cannot say whether
    // the provider received `guidance: 4` or `cfg: 4`.
    stubSuccessfulRenderer();
    const { id, sink } = await createRun({ modelId: REQUIRED_CONTROL_MODEL_ID, controls: { guidance: 4 } });

    const payload = await runImageGeneratorRun(id, ownerId, sink);

    expect(payload.status).toBe("succeeded");
    expect(imageMeta((await storedRow(id))?.meta)["effectiveRequest"]).toMatchObject({
      providerRequest: { cfg: 4 },
    });
  });

  it("records the whole provider request, not only the mapped controls", async () => {
    // A record listing `controlInput` alone says nothing about the model row's
    // own `extraInput` pins, which the payload builder copies through and the
    // provider is definitely sent.
    stubSuccessfulRenderer();
    const { id, sink } = await createRun({ modelId: ADVANCED_MODEL_ID });

    const payload = await runImageGeneratorRun(id, ownerId, sink);

    expect(payload.status).toBe("succeeded");
    expect(imageMeta((await storedRow(id))?.meta)["effectiveRequest"]).toMatchObject({
      providerRequest: { go_fast: true, prompt: expect.stringContaining("lighthouse") as unknown as string },
    });
  });

  it("refuses a strict-policy transport refusal as an unspent capacity failure", async () => {
    // The transport says "these selected references cannot travel" and creates
    // no prediction; the run must settle as an unspent refusal that names them,
    // never as a provider failure that charges the lane.
    const referenceId = await seedReadyImage();
    setImageGeneratorRendererForTesting(async (request) => {
      captured.push(request);
      return {
        ok: false,
        error: "cannot carry every selected reference",
        unsentReferences: [{ index: 1, role: "reference", reason: "inline_byte_budget" }],
      };
    });
    const { id, sink } = await createRun({
      inputs: { primary: [{ imageId: referenceId }, { imageId: referenceId }], dedicated: [] },
    });

    const payload = await runImageGeneratorRun(id, ownerId, sink);

    expect(payload.status).toBe("failed");
    expect(payload.providerOutcome).toBeNull();
    const row = await storedRow(id);
    expect(row?.failureCode).toBe(imageGeneratorDiagnosticCode("capacity_exceeded"));
    expect(row?.resultImageId).toBeNull();
    expect(row?.predictionId).toBeNull();
    expect(imageMeta(row?.meta)["result"]).toMatchObject({
      spent: false,
      unsentReferences: [{ index: 1, role: "reference", reason: "inline_byte_budget" }],
    });
  });
});

// ---------------------------------------------------------------------------
// Duplicate, version replay, and the claim
// ---------------------------------------------------------------------------

describe.skipIf(!ready)("image generator version replay", () => {
  /** Move the re-probed fixture's pin, so a settled run's capture stops matching. */
  async function reprobeTo(versionId: string): Promise<void> {
    await db().update(imageModels).set({ probedVersionId: versionId }).where(eq(imageModels.id, REPROBED_MODEL_ID));
  }

  /** A settled run on the re-probed fixture, then a pin that has moved past it. */
  async function settledSourceThenDrift(): Promise<string> {
    await reprobeTo(PINNED_VERSION);
    stubSuccessfulRenderer();
    const { id, sink } = await createRun({ modelId: REPROBED_MODEL_ID, controls: { seed: 4242 } });
    const payload = await runImageGeneratorRun(id, ownerId, sink);
    expect(payload.status).toBe("succeeded");
    await reprobeTo(REPROBED_VERSION);
    return id;
  }

  it("runs the current registered version when the duplicate does not ask to replay", async () => {
    const sourceId = await settledSourceThenDrift();
    captured = [];
    const { id, sink } = await createRun({
      modelId: REPROBED_MODEL_ID,
      sourceRunId: sourceId,
      controls: { seed: 4242 },
    });

    await runImageGeneratorRun(id, ownerId, sink);

    const row = await storedRow(id);
    expect(row?.status).toBe("succeeded");
    expect(row?.requestedVersionId).toBe(REPROBED_VERSION);
    expect(row?.sourceRunId).toBe(sourceId);
  });

  it("replays the exact captured version against the capability record that run stored", async () => {
    const sourceId = await settledSourceThenDrift();
    captured = [];
    const { id, sink } = await createRun({
      modelId: REPROBED_MODEL_ID,
      sourceRunId: sourceId,
      versionPolicy: "captured",
      controls: { seed: 4242 },
    });

    await runImageGeneratorRun(id, ownerId, sink);

    const row = await storedRow(id);
    expect(row?.status).toBe("succeeded");
    expect(row?.requestedVersionId).toBe(PINNED_VERSION);
    expect(captured.at(0)?.intent.versionId).toBe(PINNED_VERSION);
    // The explicit seed survives the replay — a variant that lost it would be
    // a different composition wearing the same request.
    expect(captured.at(0)?.intent.controls?.seed).toBe(4242);
  });

  it("refuses a replay whose source recorded no capability record for that version", async () => {
    // The honest half: without the stored snapshot, Vesper would be pointing
    // today's field bindings at yesterday's weights.
    await reprobeTo(PINNED_VERSION);
    stubSuccessfulRenderer();
    const { id: sourceId, sink: sourceSink } = await createRun({ modelId: REPROBED_MODEL_ID });
    await runImageGeneratorRun(sourceId, ownerId, sourceSink);
    await db()
      .update(imageGeneratorRuns)
      .set({ meta: {} })
      .where(eq(imageGeneratorRuns.id, sourceId));
    await reprobeTo(REPROBED_VERSION);
    captured = [];

    const { id, sink } = await createRun({
      modelId: REPROBED_MODEL_ID,
      sourceRunId: sourceId,
      versionPolicy: "captured",
    });
    const payload = await runImageGeneratorRun(id, ownerId, sink);

    expect(payload.status).toBe("failed");
    const row = await storedRow(id);
    expect(row?.failureCode).toBe(imageGeneratorDiagnosticCode("version_replay_unsafe"));
    // The current version is NOT substituted — that is the whole point.
    expect(row?.requestedVersionId).toBeNull();
    expect(captured).toHaveLength(0);
  });
});

describe.skipIf(!ready)("image generator run claim", () => {
  it("spends once when the same run is delivered to two workers at once", async () => {
    // A read-then-write claim let both deliveries see `pending` and both buy a
    // prediction; one immutable run must never be charged twice.
    stubSuccessfulRenderer();
    const { id, sink } = await createRun();

    const [first, second] = await Promise.all([
      runImageGeneratorRun(id, ownerId, sink),
      runImageGeneratorRun(id, ownerId, sink),
    ]);

    expect(captured).toHaveLength(1);
    // The loser answers with `skipped` carrying the row's status as it re-read
    // it AFTER losing the claim — already `succeeded` whenever the winner
    // settled first — so the two deliveries are told apart by which field
    // they answer with, never by the status value itself.
    const results = [first, second];
    expect(results.filter((result) => result.skipped !== undefined)).toHaveLength(1);
    expect(results.filter((result) => result.skipped === undefined && result.status === "succeeded")).toHaveLength(1);
  });
});

// ---------------------------------------------------------------------------
// Deletion and owner scoping
// ---------------------------------------------------------------------------

describe.skipIf(!ready)("image generator records", () => {
  /**
   * PROTECTS: a run's `purpose` survives from create to the finished record
   * (issue #246).
   *
   * The face-repair action's whole provenance — which character, which source
   * image, which repair method, which multi-person evidence — travels as this
   * one bag, and `createImageGeneratorRun` writes it into the SAME create-time
   * meta column that every later settle rewrites (`generatorRunMeta` merges
   * over the stored bag). Two ways to lose it are one-line edits that break
   * nothing else: dropping it from the insert, and a settle that replaces the
   * bag instead of merging into it. Either way the repair still renders and
   * the run still succeeds — the only symptom is a finished row that cannot
   * say it was a repair, which no other assertion in this suite would notice.
   *
   * Round-tripped through the real column rather than asserted on the create
   * result, because the settle is the half that can silently drop it.
   */
  it("carries a run's purpose from create through settlement to the wire record", async () => {
    stubSuccessfulRenderer();
    const purpose: ImageGeneratorRunPurpose = {
      kind: "face_repair",
      characterId: "chr-face-repair",
      sourceImageId: "img-face-repair-source",
      method: "full_frame_identity_edit",
      subjectCheck: { method: "none", subjects: null },
      identityReferences: [],
    };
    const { id, sink } = await createRun({ purpose });

    await runImageGeneratorRun(id, ownerId, sink);

    const run = await getImageGeneratorRunDetail(id, ownerId, sink);
    expect(run?.status).toBe("succeeded");
    expect(run?.purpose).toEqual(purpose);
  });

  it("reports no purpose for an ordinary bench run", async () => {
    // `null`, not an empty bag: the Generator is a freeform bench first, and a
    // reader filtering for repair runs must be able to tell the two apart.
    stubSuccessfulRenderer();
    const { id, sink } = await createRun();
    await runImageGeneratorRun(id, ownerId, sink);
    expect((await getImageGeneratorRunDetail(id, ownerId, sink))?.purpose).toBeNull();
  });

  it("deletes a run and the hidden output it points at", async () => {
    stubSuccessfulRenderer();
    const { id, sink } = await createRun();
    await runImageGeneratorRun(id, ownerId, sink);
    const run = await getImageGeneratorRunDetail(id, ownerId);
    const outputId = run?.resultImageId ?? "";
    expect(outputId).not.toBe("");

    const result = await deleteImageGeneratorRun(id, ownerId);

    expect(result).toEqual({ deleted: true, outputImagesRemoved: 1 });
    expect(await storedRow(id)).toBeUndefined();
    const [output] = await db().select({ id: images.id }).from(images).where(eq(images.id, outputId)).limit(1);
    expect(output).toBeUndefined();
  });

  it("answers another owner with nothing — read and delete alike", async () => {
    stubSuccessfulRenderer();
    const { id, sink } = await createRun();
    await runImageGeneratorRun(id, ownerId, sink);

    expect(await getImageGeneratorRunDetail(id, otherOwnerId)).toBeNull();
    expect(await deleteImageGeneratorRun(id, otherOwnerId)).toEqual({ deleted: false, outputImagesRemoved: 0 });
    // The run and its output are untouched by the foreign attempt.
    const row = await storedRow(id);
    expect(row?.status).toBe("succeeded");
    expect(row?.resultImageId).not.toBeNull();
  });

  // Falsified against a batch delete whose row statement matches the REQUESTED
  // ids instead of the owned subset. That implementation passes the single
  // foreign id above — one unowned id makes the batch return before the delete
  // ever runs — and destroys another admin's run the moment one list mixes both,
  // which is exactly what the list's multi-select delete sends.
  it("deletes only this admin's rows when one batch also names another owner's run", async () => {
    stubSuccessfulRenderer();
    const mine = await createRun();
    await runImageGeneratorRun(mine.id, ownerId, mine.sink);
    const alsoMine = await createRun();
    await runImageGeneratorRun(alsoMine.id, ownerId, alsoMine.sink);

    const foreign = await createImageGeneratorRun({
      ownerId: otherOwnerId,
      request: { modelId: PINNED_MODEL_ID, prompt: "The other admin's own bench run." },
    });
    if (!foreign.ok) throw new Error(`unexpected create refusal: ${foreign.refusal.code}`);
    await runImageGeneratorRun(foreign.run.id, otherOwnerId);

    const result = await deleteImageGeneratorRuns(
      [mine.id, alsoMine.id, foreign.run.id, mine.id],
      ownerId,
    );

    // Two rows and their two outputs: the repeated id counts once, and the
    // foreign id is absent rather than refused.
    expect(result).toEqual({ deleted: 2, outputImagesRemoved: 2 });
    expect(await storedRow(mine.id)).toBeUndefined();
    expect(await storedRow(alsoMine.id)).toBeUndefined();

    const survivor = await storedRow(foreign.run.id);
    expect(survivor?.status).toBe("succeeded");
    const [output] = await db()
      .select({ id: images.id })
      .from(images)
      .where(eq(images.id, survivor?.resultImageId ?? ""))
      .limit(1);
    expect(output).toBeDefined();
  });
});

describe.skipIf(!ready)("image generator standalone uploads (#635)", () => {
  /**
   * PROTECTS: the boundary this whole surface exists for. A direct upload and a
   * Files import both list; a run's own rendered output — the exact same
   * `generator_output` kind — never does.
   *
   * Falsified against an implementation that reads back by `(owner, kind)`
   * alone: that reading lists the run's rendered image beside the two
   * uploads, which is precisely the leak issue #635's acceptance criteria
   * forbid.
   */
  it("lists only standalone uploads, never a run's own rendered output", async () => {
    stubSuccessfulRenderer();
    const { id, sink } = await createRun();
    await runImageGeneratorRun(id, ownerId, sink);
    const run = await getImageGeneratorRunDetail(id, ownerId);
    const outputId = run?.resultImageId ?? "";
    expect(outputId).not.toBe("");

    const uploaded = await uploadImageGeneratorReference({
      userId: ownerId,
      dataUrl: await testPngDataUrl(64, 64),
      fileName: "pose.png",
    });
    expect(uploaded.ok).toBe(true);

    const importDataUrl = await testPngDataUrl(64, 64);
    const imported = await importAdminFilesImageReference({
      userId: ownerId,
      buffer: Buffer.from(importDataUrl.slice(importDataUrl.indexOf(",") + 1), "base64"),
      fileName: "depth.png",
      adminFilePath: "refs/depth.png",
    });
    expect(imported.ok).toBe(true);
    if (!uploaded.ok || !imported.ok) return;

    const listedIds = (await listImageGeneratorUploads(ownerId)).map((upload) => upload.imageId);
    expect(listedIds).toEqual(expect.arrayContaining([uploaded.imageId, imported.imageId]));
    expect(listedIds).not.toContain(outputId);
  });

  it("deletes an uploaded reference — the row and its file both go", async () => {
    const uploaded = await uploadImageGeneratorReference({
      userId: ownerId,
      dataUrl: await testPngDataUrl(64, 64),
      fileName: "control.png",
    });
    expect(uploaded.ok).toBe(true);
    if (!uploaded.ok) return;

    expect(await deleteImageGeneratorUpload(ownerId, uploaded.imageId)).toEqual({ status: "deleted" });
    const [row] = await db().select({ id: images.id }).from(images).where(eq(images.id, uploaded.imageId)).limit(1);
    expect(row).toBeUndefined();
  });

  /**
   * PROTECTS: the delete door cannot reach a run's output even given its exact
   * id — the same boundary the list assertion above proves, from the other
   * side. A `deleteOwnedImage(id, owner, { kind: "generator_output" })` call
   * (the kind-only guard every other hidden-kind delete uses) would pass this
   * id straight through and destroy the run's evidence of what it rendered.
   */
  it("never deletes a run's own output through the uploads door, even with the exact id", async () => {
    stubSuccessfulRenderer();
    const { id, sink } = await createRun();
    await runImageGeneratorRun(id, ownerId, sink);
    const run = await getImageGeneratorRunDetail(id, ownerId);
    const outputId = run?.resultImageId ?? "";
    expect(outputId).not.toBe("");

    expect(await deleteImageGeneratorUpload(ownerId, outputId)).toEqual({ status: "not_found" });
    const [row] = await db().select({ id: images.id }).from(images).where(eq(images.id, outputId)).limit(1);
    expect(row).toBeDefined();
  });

  it("answers another owner with nothing — the upload survives untouched", async () => {
    const uploaded = await uploadImageGeneratorReference({
      userId: ownerId,
      dataUrl: await testPngDataUrl(64, 64),
      fileName: "foreign-check.png",
    });
    expect(uploaded.ok).toBe(true);
    if (!uploaded.ok) return;

    expect(await deleteImageGeneratorUpload(otherOwnerId, uploaded.imageId)).toEqual({ status: "not_found" });
    const [row] = await db().select({ id: images.id }).from(images).where(eq(images.id, uploaded.imageId)).limit(1);
    expect(row).toBeDefined();
  });

  /**
   * PROTECTS: an upload a run still records as an input survives its delete.
   * Removing it would settle a not-yet-started run as `input_missing` and break
   * a settled run's input thumbnail and Duplicate. Covers both input arrays,
   * and that deleting the runs frees the upload again.
   *
   * Falsified against the owner+kind+source predicate alone: that purges both
   * uploads while the runs below are still pending.
   */
  it("refuses to delete an upload a run still records as an input, until the run is gone", async () => {
    const primary = await uploadImageGeneratorReference({
      userId: ownerId,
      dataUrl: await testPngDataUrl(64, 64),
      fileName: "identity.png",
    });
    const pose = await uploadImageGeneratorReference({
      userId: ownerId,
      dataUrl: await testPngDataUrl(64, 64),
      fileName: "pose.png",
    });
    expect(primary.ok && pose.ok).toBe(true);
    if (!primary.ok || !pose.ok) return;

    const first = await createRun({ inputs: { primary: [{ imageId: primary.imageId }], dedicated: [] } });
    const second = await createRun({
      modelId: DEDICATED_MODEL_ID,
      inputs: { primary: [{ imageId: primary.imageId }], dedicated: [{ role: "pose", imageId: pose.imageId }] },
    });

    expect(await deleteImageGeneratorUpload(ownerId, primary.imageId)).toEqual({ status: "in_use", runCount: 2 });
    expect(await deleteImageGeneratorUpload(ownerId, pose.imageId)).toEqual({ status: "in_use", runCount: 1 });
    const survivors = await db()
      .select({ id: images.id })
      .from(images)
      .where(inArray(images.id, [primary.imageId, pose.imageId]));
    expect(survivors).toHaveLength(2);

    await deleteImageGeneratorRun(second.id, ownerId);
    expect(await deleteImageGeneratorUpload(ownerId, pose.imageId)).toEqual({ status: "deleted" });
    expect(await deleteImageGeneratorUpload(ownerId, primary.imageId)).toEqual({ status: "in_use", runCount: 1 });

    await deleteImageGeneratorRun(first.id, ownerId);
    expect(await deleteImageGeneratorUpload(ownerId, primary.imageId)).toEqual({ status: "deleted" });
  });

  /**
   * PROTECTS: only this admin's own runs hold an upload. Run creation records
   * `inputs` without resolving them, so another admin can store a run naming
   * this admin's image id.
   *
   * Falsified against an in-use guard with no `owner_id` condition: the
   * foreign run below then blocks the delete as `in_use` and reveals how many
   * of another admin's runs name the id.
   */
  it("ignores another admin's run that names the upload — the delete still succeeds", async () => {
    const uploaded = await uploadImageGeneratorReference({
      userId: ownerId,
      dataUrl: await testPngDataUrl(64, 64),
      fileName: "shared-id.png",
    });
    expect(uploaded.ok).toBe(true);
    if (!uploaded.ok) return;

    const foreign = await createImageGeneratorRun({
      ownerId: otherOwnerId,
      request: {
        modelId: PINNED_MODEL_ID,
        prompt: "The other admin's run naming a foreign upload.",
        inputs: { primary: [{ imageId: uploaded.imageId }], dedicated: [] },
      },
    });
    if (!foreign.ok) throw new Error(`unexpected create refusal: ${foreign.refusal.code}`);

    expect(await deleteImageGeneratorUpload(ownerId, uploaded.imageId)).toEqual({ status: "deleted" });
    const [row] = await db().select({ id: images.id }).from(images).where(eq(images.id, uploaded.imageId)).limit(1);
    expect(row).toBeUndefined();
  });

  /**
   * PROTECTS: `deleteImageGeneratorUploads`'s own contract — the uploads
   * panel's multi-select delete. One batch names a free upload, an
   * upload a run still records as an input, that same run's OWN rendered
   * output, a foreign owner's upload, and the free upload's id a second time.
   * The result must be EXACTLY `{ deleted: [free], inUse: [inUse] }`: the
   * in-use upload, the run's output, and the foreign upload all survive
   * untouched, and the repeated id is reported once rather than twice.
   *
   * Falsified against an implementation that reports every requested id as
   * deleted — never re-checking each id's own outcome — and against one that
   * stops the whole batch at the first refusal instead of running every id
   * through {@link deleteImageGeneratorUpload}'s own guards in turn, which
   * would leave `inUse`/the run output/the foreign row unreached and the
   * result short of `free`.
   */
  it("resolves a mixed batch to exactly the ids that could go, leaving the rest untouched", async () => {
    stubSuccessfulRenderer();
    const free = await uploadImageGeneratorReference({
      userId: ownerId,
      dataUrl: await testPngDataUrl(64, 64),
      fileName: "free.png",
    });
    const inUse = await uploadImageGeneratorReference({
      userId: ownerId,
      dataUrl: await testPngDataUrl(64, 64),
      fileName: "in-use.png",
    });
    expect(free.ok && inUse.ok).toBe(true);
    if (!free.ok || !inUse.ok) return;

    // Holds `inUse` as an input — never run, so its `inputs` column is set at
    // create time, exactly as the single-delete "refuses ... in_use" case
    // above relies on.
    await createRun({ inputs: { primary: [{ imageId: inUse.imageId }], dedicated: [] } });

    const { id, sink } = await createRun();
    await runImageGeneratorRun(id, ownerId, sink);
    const outputId = (await getImageGeneratorRunDetail(id, ownerId))?.resultImageId ?? "";
    expect(outputId).not.toBe("");

    const foreign = await uploadImageGeneratorReference({
      userId: otherOwnerId,
      dataUrl: await testPngDataUrl(64, 64),
      fileName: "foreign.png",
    });
    expect(foreign.ok).toBe(true);
    if (!foreign.ok) return;

    const result = await deleteImageGeneratorUploads(ownerId, [
      free.imageId,
      inUse.imageId,
      outputId,
      foreign.imageId,
      free.imageId,
    ]);

    expect(result).toEqual({ deleted: [free.imageId], inUse: [inUse.imageId] });

    const [freeRow] = await db().select({ id: images.id }).from(images).where(eq(images.id, free.imageId)).limit(1);
    expect(freeRow).toBeUndefined();

    const survivors = await db()
      .select({ id: images.id })
      .from(images)
      .where(inArray(images.id, [inUse.imageId, outputId, foreign.imageId]));
    expect(survivors).toHaveLength(3);
  });
});

// ---------------------------------------------------------------------------
// More than one image per run
// ---------------------------------------------------------------------------

/**
 * A renderer that answers each pass of a fan-out in turn, so the passes can be
 * told apart — `provider_failed` is a prediction the provider lost.
 */
function stubSequencedRenderer(passes: readonly ("ok" | "provider_failed")[]): void {
  let pass = 0;
  setImageGeneratorRendererForTesting(async (request) => {
    captured.push(request);
    const outcome = passes[pass] ?? "ok";
    pass += 1;
    const predictionId = `pred_generator_${String(pass)}`;
    if (outcome === "provider_failed") {
      return { ok: false, error: "replicate 503: service unavailable", predictionId };
    }
    return { ok: true, image: await testPngBuffer(), predictionId, executedVersionId: EXECUTED_VERSION };
  });
}

describe.skipIf(!ready)("image generator multi-image runs", () => {
  // Falsified against a runner that renders once whatever the count says: every
  // registered model returns one image per prediction, so N images can only be
  // N predictions — and against a delete that sweeps `result_image_id` alone,
  // which would leave two hidden images with nothing in the database pointing
  // at them.
  it("renders one prediction per image from a single compiled plan, and deletes every one of them", async () => {
    stubSequencedRenderer(["ok", "ok", "ok"]);
    const { id, sink } = await createRun({ controls: { imageCount: 3 } });

    const payload = await runImageGeneratorRun(id, ownerId, sink);

    expect(payload.status).toBe("succeeded");
    expect(payload.providerOutcome).toBe(true);
    // ONE compiled intent, handed to the seam three times — object identity,
    // because a runner that re-planned per image would re-decide the request
    // (and re-run the pre-spend gates) between paid predictions.
    expect(captured).toHaveLength(3);
    expect(captured[1]?.intent).toBe(captured[0]?.intent);
    expect(captured[2]?.intent).toBe(captured[0]?.intent);
    // No seed travels: an unseeded fan-out leaves each prediction to the
    // provider, which is what makes three renders three different pictures.
    expect(captured.every((request) => request.intent.controls?.seed === undefined)).toBe(true);

    const run = await getImageGeneratorRunDetail(id, ownerId, sink);
    const outputs = imageGeneratorRunOutputsOf({ result: run?.result ?? null });
    expect(outputs.map((output) => output.index)).toEqual([1, 2, 3]);
    expect(outputs.map((output) => output.predictionId)).toEqual([
      "pred_generator_1",
      "pred_generator_2",
      "pred_generator_3",
    ]);
    const storedIds = imageGeneratorRunOutputImageIds(outputs);
    expect(storedIds).toHaveLength(3);
    // The column keeps naming the FIRST output — the thumbnail, the lineage
    // pointer and the FK-SET-NULL target are unchanged by a fan-out.
    expect(run?.resultImageId).toBe(storedIds[0]);
    expect(run?.predictionId).toBe("pred_generator_1");
    expect(await db().select({ id: images.id }).from(images).where(eq(images.ownerId, ownerId))).toHaveLength(3);

    const result = await deleteImageGeneratorRun(id, ownerId);

    expect(result).toEqual({ deleted: true, outputImagesRemoved: 3 });
    expect(await db().select({ id: images.id }).from(images).where(eq(images.ownerId, ownerId))).toHaveLength(0);
  });

  // Falsified against a settle that fails the whole run when any pass failed:
  // that discards paid images the operator can no longer see, and reports a
  // dead lane to the breaker on the strength of a provider that answered twice.
  it("keeps what a partly failed fan-out rendered, and reports the provider alive", async () => {
    stubSequencedRenderer(["ok", "provider_failed", "ok"]);
    const { id, sink } = await createRun({ controls: { imageCount: 3 } });

    const payload = await runImageGeneratorRun(id, ownerId, sink);

    expect(payload.status).toBe("succeeded");
    expect(payload.providerOutcome).toBe(true);
    const run = await getImageGeneratorRunDetail(id, ownerId, sink);
    expect(run?.status).toBe("succeeded");
    expect(run?.failureCode).toBeNull();
    const outputs = imageGeneratorRunOutputsOf({ result: run?.result ?? null });
    expect(outputs.map((output) => output.failureCode)).toEqual([
      null,
      imageGeneratorDiagnosticCode("render_failed"),
      null,
    ]);
    expect(imageGeneratorRunOutputImageIds(outputs)).toHaveLength(2);
  });

  // Falsified against a runner that drops the seed, or trims the count, to make
  // the pair work: both spend real money on a request nobody made, and the
  // seeded arm would render the same picture three times over.
  it("refuses an explicit seed beside a multi-image count, before spend", async () => {
    stubSuccessfulRenderer();
    const { id, sink } = await createRun({ controls: { seed: 7, imageCount: 3 } });

    const payload = await runImageGeneratorRun(id, ownerId, sink);

    expect(payload.status).toBe("failed");
    expect(payload.providerOutcome).toBeNull();
    expect(captured).toHaveLength(0);
    const row = await storedRow(id);
    expect(row?.failureCode).toBe(imageGeneratorDiagnosticCode("control_refused"));
    expect(row?.error).toContain("seed 7");
    expect(codes(sink)).toContain(imageGeneratorDiagnosticCode("control_refused"));
  });
});

// ---------------------------------------------------------------------------
// The seeded Seedream rows, as the Generator sees their final Replicate requests
// ---------------------------------------------------------------------------

/**
 * #336/#337 regression: adding family adapters must keep both Seedream endpoints
 * on their reviewed Replicate request shape. The Generator assembles the request
 * with the provider package's own preview builder before spending; the injected
 * renderer prevents a network call, while the stored record redacts reference
 * URLs but keeps every literal provider key and setting.
 */
const SEEDREAM45_ID = "imgmdlseedream45aaaaaaaa";
const SEEDREAM5_LITE_ID = "imgmdlseedream5liteaaaaa";
const SEEDREAM45_VERSION = "9fe3b8282dcb9d9063b05e33210a1432801f7c5a6641db944baefcec4886761a";
const SEEDREAM5_LITE_VERSION = "eeb2857d94c49a5bcbc9d6c6057416e1d3b1a2735a16e08e4def9bf7ee22ec71";

describe.skipIf(!ready)("image generator over the seeded Seedream family", () => {
  beforeAll(async () => {
    if (!ready) return;
    const rows = await db()
      .select({ id: imageModels.id })
      .from(imageModels)
      .where(inArray(imageModels.id, [SEEDREAM45_ID, SEEDREAM5_LITE_ID]));
    expect(rows, "the migrated database must carry both seeded Seedream rows").toHaveLength(2);
  });

  it.each([
    {
      endpoint: "Seedream 4.5",
      modelId: SEEDREAM45_ID,
      slug: "bytedance/seedream-4.5",
      version: SEEDREAM45_VERSION,
      fields: { size: "2K", max_images: 1, sequential_image_generation: "disabled" },
    },
    {
      endpoint: "Seedream 5 Lite",
      modelId: SEEDREAM5_LITE_ID,
      slug: "bytedance/seedream-5-lite",
      version: SEEDREAM5_LITE_VERSION,
      fields: { size: "2K", max_images: 1, sequential_image_generation: "disabled", output_format: "png" },
    },
  ])("keeps the $endpoint literal provider request after family registration", async ({
    modelId,
    slug,
    version,
    fields,
  }) => {
    setImageGeneratorRendererForTesting(async (request) => {
      captured.push(request);
      return {
        ok: true,
        image: await testPngBuffer(),
        predictionId: "pred_seedream_1",
        executedVersionId: request.intent.versionId,
      };
    });
    const first = await seedReadyImage();
    const second = await seedReadyImage();
    const { id, sink } = await createRun({
      modelId,
      inputs: { primary: [{ imageId: first }, { imageId: second }], dedicated: [] },
      controls: { aspect: "3:4" },
    });

    const payload = await runImageGeneratorRun(id, ownerId, sink);
    expect(payload.status).toBe("succeeded");
    expect(captured).toHaveLength(1);
    expect(captured[0]?.intent.profile.model.slug).toBe(slug);
    expect(captured[0]?.intent.versionId).toBe(version);
    expect(captured[0]?.intent.references).toHaveLength(2);

    const row = await storedRow(id);
    const effective = imageMeta(row?.meta)["effectiveRequest"] as
      | { prompt?: string; providerRequest?: Record<string, unknown> }
      | undefined;
    expect(effective?.prompt).toBe(row?.finalPrompt);
    expect(effective?.providerRequest).toEqual({
      prompt: row?.finalPrompt,
      image_input: "[2 images]",
      aspect_ratio: "3:4",
      ...fields,
      ...(modelId === SEEDREAM45_ID ? { disable_safety_checker: disableSafetyChecker() } : {}),
    });
  });
});

// ---------------------------------------------------------------------------
// The seeded FLUX.2 klein 4B rows, as the Generator sees them
// ---------------------------------------------------------------------------

/**
 * These three rows are NOT planted by this suite. They are what migration 0136
 * seeded into the migrated database, read by id — which is the point: the
 * acceptance question is whether a fresh or upgraded database's own rows are
 * selectable and runnable in the admin bench, and a fixture copy of them would
 * answer a different question.
 *
 * `image-model-seeds.int.test.ts` owns the other half — that each seeded row's
 * probe-owned columns equal what `probeReplicateModel` derives from the
 * captured schema. Together: the columns are the probe's, and these are the
 * controls the Generator builds from them.
 */
const KLEIN_DISTILLED_ID = "imgmdlklein4baaaaaaaaaaa";
const KLEIN_BASE_ID = "imgmdlklein4bbaseaaaaaaa";
const KLEIN_BASE_LORA_ID = "imgmdlklein4bbaseloraaaa";
const KLEIN_BASE_LORA_SLUG = "black-forest-labs/flux-2-klein-4b-base-lora";
const KLEIN_DISTILLED_VERSION = "8e9c42d77b10a2a41af823ac4500f7545be6ebc4e745830fc3f3de10de200542";
const KLEIN_BASE_LORA_VERSION = "c8ca755d41dd4a19b8fe1f50247bc6b37c73ac5321af8277d97c5e66e803ecdc";
/** A curated LoRA for the klein LoRA arm — the bench fixture above names another model. */
const KLEIN_LORA_ID = "imglorakleinbaseloraaaaa";
/** A second curated LoRA, carrying a trigger word, for the prompt-addition case (#567). */
const KLEIN_LORA_TRIGGER_ID = "imglorakleintriggeraaaaa";

describe.skipIf(!ready)("image generator over the seeded FLUX.2 klein 4B rows", () => {
  /**
   * A renderer that answers with the version it was ASKED for, the way the
   * provider does on a successful prediction. The suite's shared stub returns a
   * constant, which cannot tell a recorded pin apart from a recorded answer.
   */
  function stubVersionEchoingRenderer(): void {
    setImageGeneratorRendererForTesting(async (request) => {
      captured.push(request);
      const requested = request.intent.versionId;
      // `ResolvedImageAttempt` spells "this request named no version" as NULL,
      // never undefined (`render-intent.ts`): a bare-slug request records null
      // so a reader can tell "no pin was asked for" apart from "the column was
      // never written". `ImageRenderIntent.versionId` is optional, so the
      // attempt record has to be narrowed here rather than passed through. The
      // klein rows below always carry a pin, so `?? null` never fires in these
      // cases — it is what makes the stub a legal `GeneratorRenderer` instead
      // of a shape only an untypechecked test could return.
      const recordedVersionId = requested ?? null;
      return {
        ok: true,
        image: await testPngBuffer(),
        predictionId: "pred_klein_1",
        executedVersionId: requested,
        attempt: {
          shape: null,
          modelId: KLEIN_DISTILLED_ID,
          modelSlug: "black-forest-labs/flux-2-klein-4b",
          profileId: "image-generator/run",
          task: "item",
          promptStrategy: "text_to_image_description",
          requestedVersionId: recordedVersionId,
          seed: null,
          appliedControls: {},
          droppedControls: [],
          sentReferenceRoles: [],
          predictionId: "pred_klein_1",
          executedVersionId: recordedVersionId,
        },
      };
    });
  }

  beforeAll(async () => {
    if (!ready) return;
    // Fail here rather than through a confusing refusal in each case: the rows
    // come from migration 0136, so a database that lacks them is unmigrated.
    const rows = await db()
      .select({ id: imageModels.id })
      .from(imageModels)
      .where(inArray(imageModels.id, [KLEIN_DISTILLED_ID, KLEIN_BASE_ID, KLEIN_BASE_LORA_ID]));
    expect(
      rows,
      "migration 0136 must have seeded the three FLUX.2 klein 4B rows — re-run pnpm db:migrate",
    ).toHaveLength(3);

    // Curated for the LoRA arm specifically. Planted delete-first like every
    // other global registry fixture in this suite.
    await db().delete(imageLoras).where(inArray(imageLoras.id, [KLEIN_LORA_ID, KLEIN_LORA_TRIGGER_ID]));
    await db()
      .insert(imageLoras)
      .values([
        {
          id: KLEIN_LORA_ID,
          label: "Klein Base LoRA Fixture",
          locatorType: "https_url",
          locator: "https://example.test/klein-style.safetensors",
          compatibleModelSlugs: [KLEIN_BASE_LORA_SLUG],
          // Empty means "any version of a compatible slug", which is what keeps
          // this fixture from pinning the assertion to today's version id.
          compatibleVersionIds: [],
          defaultScale: 1,
          minimumScale: 0.5,
          maximumScale: 1.5,
          allowedTasks: ["scene"],
        },
        {
          // A second row, carrying a trigger word the existing fixture leaves
          // empty, so the prompt-addition mechanism
          // (`applyImageLoraPromptAdditions`, packages/image-system/src/core/loras/image-loras.ts)
          // has something to weave. A synthetic HTTPS locator like its sibling.
          id: KLEIN_LORA_TRIGGER_ID,
          label: "Klein Base LoRA Trigger Fixture",
          locatorType: "https_url",
          locator: "https://example.test/klein-trigger.safetensors",
          compatibleModelSlugs: [KLEIN_BASE_LORA_SLUG],
          compatibleVersionIds: [],
          defaultScale: 1,
          minimumScale: 0.5,
          maximumScale: 1.5,
          triggerWords: ["kleinsig"],
          allowedTasks: ["scene"],
        },
      ]);
  });

  afterAll(async () => {
    if (ready) await db().delete(imageLoras).where(inArray(imageLoras.id, [KLEIN_LORA_ID, KLEIN_LORA_TRIGGER_ID]));
  });

  it("runs the seeded row because its stored probed_version_id is the pin", async () => {
    // The "runnable" gate the model select reads is `pinnedImageModelVersion`,
    // which returns `probed_version_id` when the slug carries no `:version`.
    // These rows carry BARE slugs — the bare-slug prediction endpoint is
    // official-models-only — so without that column they would be offered
    // disabled as "no pinned version".
    stubVersionEchoingRenderer();
    const { id, sink } = await createRun({ modelId: KLEIN_DISTILLED_ID });

    const payload = await runImageGeneratorRun(id, ownerId, sink);
    expect(payload.status).toBe("succeeded");

    const run = await getImageGeneratorRunDetail(id, ownerId, sink);
    // The pin travels INSIDE the intent, and it is this row's probed version.
    expect(captured[0]?.intent.versionId).toBe(KLEIN_DISTILLED_VERSION);
    expect(run?.requestedVersionId).toBe(KLEIN_DISTILLED_VERSION);
    // And what is RECORDED as executed is the provider's answer, recorded
    // separately from the request. A stored `probed_version_id` makes THIS run
    // explicit; it is not evidence that some other bare-slug request elsewhere
    // resolved to the same version. The re-probed fixture case above covers the
    // two diverging.
    expect(run?.executedVersionId).toBe(KLEIN_DISTILLED_VERSION);
  });

  it("records the provider's executed version rather than echoing the pin", async () => {
    // The stored pin says what the request ASKED for. What ran is a separate
    // fact, and only the provider states it — a bare `owner/name` slug resolves
    // `latest_version` server-side, so a row carrying `probed_version_id` is not
    // proof that every bare-slug request anywhere resolved to that version.
    // Here the provider answers with a different id, and the row must keep both.
    const provider = "0000000000000000000000000000000000000000000000000000000000000042";
    setImageGeneratorRendererForTesting(async (request) => {
      captured.push(request);
      return {
        ok: true,
        image: await testPngBuffer(),
        predictionId: "pred_klein_moved",
        executedVersionId: provider,
        attempt: {
          shape: null,
          modelId: KLEIN_DISTILLED_ID,
          modelSlug: "black-forest-labs/flux-2-klein-4b",
          profileId: "image-generator/run",
          task: "item",
          promptStrategy: "text_to_image_description",
          // Null, not undefined, when the intent names no version — the
          // `ResolvedImageAttempt` contract, same as the echoing stub above.
          requestedVersionId: request.intent.versionId ?? null,
          seed: null,
          appliedControls: {},
          droppedControls: [],
          sentReferenceRoles: [],
          predictionId: "pred_klein_moved",
          executedVersionId: provider,
        },
      };
    });
    const { id, sink } = await createRun({ modelId: KLEIN_DISTILLED_ID });

    await runImageGeneratorRun(id, ownerId, sink);

    const run = await getImageGeneratorRunDetail(id, ownerId, sink);
    expect(run?.requestedVersionId).toBe(KLEIN_DISTILLED_VERSION);
    expect(run?.executedVersionId).toBe(provider);
  });

  it("offers guidance on -base and refuses it on -base-lora, before any spend", async () => {
    // The whole reason the three endpoints are three rows. `-base` declares a
    // `guidance` input and binds the normalized control; `-base-lora` declares
    // none, so asking for one has to refuse here rather than be posted to a
    // field that version does not own.
    stubVersionEchoingRenderer();
    const accepted = await createRun({ modelId: KLEIN_BASE_ID, controls: { guidance: 4 } });
    const payload = await runImageGeneratorRun(accepted.id, ownerId, accepted.sink);
    expect(payload.status).toBe("succeeded");
    expect(captured).toHaveLength(1);

    captured = [];
    const refused = await createRun({ modelId: KLEIN_BASE_LORA_ID, controls: { guidance: 4 } });
    await runImageGeneratorRun(refused.id, ownerId, refused.sink);

    const row = await storedRow(refused.id);
    expect(row?.status).toBe("failed");
    expect(row?.failureCode).toBe(imageGeneratorDiagnosticCode("control_refused"));
    expect(captured).toHaveLength(0);
  });

  it("sends a curated LoRA through the -base-lora array pair", async () => {
    // The #563 join: this version declares `lora_weights`/`lora_scales` as
    // LISTS, so the pair resolves with `arity: "array"` and the mapper wraps
    // each resolved value in a singleton. The literal wire shape is proven in
    // packages/image-system/src/server/providers/replicate/lora-final-wire.test.ts; what this asserts is
    // that the seeded row's stored bindings are enough to resolve the LoRA at
    // all, on the one klein endpoint that has them.
    stubVersionEchoingRenderer();
    const { id, sink } = await createRun({
      modelId: KLEIN_BASE_LORA_ID,
      controls: { lora: { id: KLEIN_LORA_ID } },
    });

    const payload = await runImageGeneratorRun(id, ownerId, sink);
    expect(payload.status).toBe("succeeded");
    const run = await getImageGeneratorRunDetail(id, ownerId, sink);
    expect(run?.failureCode).toBeNull();
    expect(captured[0]?.intent.resolvedLora).toMatchObject({ id: KLEIN_LORA_ID, scale: 1 });
  });

  it("refuses a LoRA on the two endpoints that declare no LoRA input", async () => {
    // Same curated row, a sibling that has nowhere to put it: `-base` declares
    // no LoRA input AND the row is curated for the LoRA arm's slug alone, so
    // either rule may settle it first. Which one is not the point — that the
    // refusal happens before any spend is.
    stubVersionEchoingRenderer();
    const { id, sink } = await createRun({ modelId: KLEIN_BASE_ID, controls: { lora: { id: KLEIN_LORA_ID } } });

    await runImageGeneratorRun(id, ownerId, sink);

    const row = await storedRow(id);
    expect(row?.status).toBe("failed");
    expect(captured).toHaveLength(0);
  });

  it("accepts a declared output_megapixels member and refuses an undeclared one", async () => {
    // `output_megapixels` is a STRING enum and deliberately not a control: it
    // is a raw Advanced input, validated against the members the probe recorded.
    // A numeric reading of it — or a `resolutionTier` binding — would send a
    // value this version rejects.
    stubVersionEchoingRenderer();
    const accepted = await createRun({
      modelId: KLEIN_DISTILLED_ID,
      providerInputs: { output_megapixels: "2" },
    });
    const payload = await runImageGeneratorRun(accepted.id, ownerId, accepted.sink);
    expect(payload.status).toBe("succeeded");
    expect(captured[0]?.intent.profile.profile.providerOverrides).toMatchObject({ output_megapixels: "2" });

    captured = [];
    const refused = await createRun({
      modelId: KLEIN_DISTILLED_ID,
      // Not a member: the enum is 0.25/0.5/1/2/4.
      providerInputs: { output_megapixels: "3" },
    });
    await runImageGeneratorRun(refused.id, ownerId, refused.sink);

    const row = await storedRow(refused.id);
    expect(row?.failureCode).toBe(imageGeneratorDiagnosticCode("provider_input_rejected"));
    expect(row?.error).toContain("must be one of");
    expect(captured).toHaveLength(0);
  });

  const reservedBagCases: {
    rejects: string;
    modelId: string;
    providerInputs: Record<string, string | number | boolean>;
    detail: string;
  }[] = [
    {
      // The safety toggle is application-owned in two ways at once: the
      // transport overwrites it with the deployment's own posture, and the row
      // pins it. Neither makes it settable per run.
      rejects: "the safety toggle",
      modelId: KLEIN_DISTILLED_ID,
      providerInputs: { disable_safety_checker: false },
      detail: "pinned by the model's reviewed configuration",
    },
    {
      rejects: "the pinned accelerated-sampling flag",
      modelId: KLEIN_BASE_ID,
      providerInputs: { go_fast: false },
      detail: "pinned by the model's reviewed configuration",
    },
    {
      rejects: "the LoRA weights list",
      modelId: KLEIN_BASE_LORA_ID,
      providerInputs: { lora_weights: "https://example.test/other.safetensors" },
      detail: "curated LoRA library",
    },
    {
      rejects: "the LoRA scales list",
      modelId: KLEIN_BASE_LORA_ID,
      providerInputs: { lora_scales: 1 },
      detail: "curated LoRA library",
    },
    {
      rejects: "the aspect key the render path writes",
      modelId: KLEIN_DISTILLED_ID,
      providerInputs: { aspect_ratio: "3:4" },
      detail: "owned by the render path",
    },
    {
      rejects: "the reference array",
      modelId: KLEIN_DISTILLED_ID,
      providerInputs: { images: "https://elsewhere.invalid/face.png" },
      detail: "owned by the render path",
    },
  ];
  it.each(reservedBagCases)(
    "refuses $rejects as a raw advanced value, before spend",
    async ({ modelId, providerInputs, detail }) => {
      stubVersionEchoingRenderer();
      const { id, sink } = await createRun({ modelId, providerInputs });

      await runImageGeneratorRun(id, ownerId, sink);

      const row = await storedRow(id);
      expect(row?.status).toBe("failed");
      expect(row?.failureCode).toBe(imageGeneratorDiagnosticCode("provider_input_rejected"));
      expect(row?.error).toContain(detail);
      expect(captured).toHaveLength(0);
    },
  );

  it("takes five references on a seeded row, and refuses the sixth", async () => {
    // The cap the `Maximum N images` prose pattern produced. Before it the same
    // schema derived 3, and references four and five would have been refused
    // here on a model that accepts them.
    stubVersionEchoingRenderer();
    const sources: string[] = [];
    for (let index = 0; index < 5; index += 1) sources.push(await seedReadyImage());
    const { id, sink } = await createRun({
      modelId: KLEIN_BASE_LORA_ID,
      inputs: { primary: sources.map((imageId) => ({ imageId })), dedicated: [] },
    });

    const payload = await runImageGeneratorRun(id, ownerId, sink);
    expect(payload.status).toBe("succeeded");
    expect(captured[0]?.intent.references).toHaveLength(5);
    expect(captured[0]?.intent.versionId).toBe(KLEIN_BASE_LORA_VERSION);

    captured = [];
    const sixth = await seedReadyImage();
    const over = await createRun({
      modelId: KLEIN_BASE_LORA_ID,
      inputs: { primary: [...sources, sixth].map((imageId) => ({ imageId })), dedicated: [] },
    });
    await runImageGeneratorRun(over.id, ownerId, over.sink);

    const row = await storedRow(over.id);
    // Never a trim: the admin asked for six, and a refusal is what comes back.
    expect(row?.failureCode).toBe(imageGeneratorDiagnosticCode("capacity_exceeded"));
    expect(captured).toHaveLength(0);
  });

  // ---------------------------------------------------------------------
  // Generator cross-stack, adapter half (#567)
  // ---------------------------------------------------------------------

  it("passes the authored prompt through untouched, references in caller order under the neutral role, the row's pin, and the bench's own execution policy", async () => {
    // `captured[0].intent.prompt` is the RAW text `prepareGeneratorRequest`
    // builds from the run row, before any compile step runs — it is what the
    // (stubbed) render seam would have been handed regardless of adapter, so
    // what this proves is that nothing in the Generator's own request
    // construction rewrites it. The klein adapter composes no `preparePrompt`
    // (packages/image-system/src/models/families/flux/klein.ts), so nothing deeper
    // has a hook to rewrite it either; the literal wire-level guarantee —
    // that the fully compiled prompt reaches the provider unchanged — is
    // proven end to end in packages/image-system/src/server/providers/replicate/render.test.ts,
    // which runs the real transport against a stubbed `fetch` rather than a
    // stubbed renderer.
    stubVersionEchoingRenderer();
    const first = await seedReadyImage();
    const second = await seedReadyImage();
    const prompt = "A pair of twin lighthouses at dusk, storm rolling in from the north.";
    const { id, sink } = await createRun({
      modelId: KLEIN_DISTILLED_ID,
      prompt,
      inputs: {
        primary: [
          { imageId: first, purpose: "location" },
          { imageId: second, purpose: "identity" },
        ],
        dedicated: [],
      },
    });

    const payload = await runImageGeneratorRun(id, ownerId, sink);
    expect(payload.status).toBe("succeeded");

    const request = captured[0];
    expect(request?.intent.prompt).toBe(prompt);
    // The purpose never routes: the planner sees `reference`, in caller order,
    // for both — not the roles the admin recorded as provenance.
    expect(request?.intent.references.map((reference) => reference.role)).toEqual(["reference", "reference"]);
    expect(request?.intent.versionId).toBe(KLEIN_DISTILLED_VERSION);
    // No adapter execution hint exists for any klein variant, so the bench's
    // own numbers govern untouched — the fallback `benchExecutionPolicy`
    // (apps/web/src/server/images/model-adapters.ts) returns when
    // `adapterForImageModel(...).executionHints` is absent.
    expect(request?.intent.executionPolicy).toEqual({
      startupBudgetMs: 8 * 60_000,
      renderBudgetMs: 3 * 60_000,
      maxStartupRetries: 1,
    });

    // The stored record keeps the purposes the admin chose, in the same order.
    const run = await getImageGeneratorRunDetail(id, ownerId, sink);
    expect(run?.inputs.primary.map((entry) => entry.purpose)).toEqual(["location", "identity"]);
  });

  it("weaves a LoRA's trigger word into the compiled prompt, leaving the authored text otherwise unchanged", async () => {
    // `runImageGeneratorRun` calls `prepareGeneratorRequest`, which runs the
    // REAL `planImageRender` → `compileProfileRenderPlan` before the render
    // seam is ever reached — stubbing the renderer only replaces the provider
    // call, not the compile step. `finalPrompt` is therefore the real output
    // of `applyImageLoraPromptAdditions`
    // (packages/image-system/src/core/loras/image-loras.ts), the library's existing
    // prompt-addition mechanism, not something this test recomputes.
    stubVersionEchoingRenderer();
    const prompt = "A lighthouse keeper's cottage on a wind-scoured cliff.";
    const { id, sink } = await createRun({
      modelId: KLEIN_BASE_LORA_ID,
      prompt,
      controls: { lora: { id: KLEIN_LORA_TRIGGER_ID } },
    });

    const payload = await runImageGeneratorRun(id, ownerId, sink);
    expect(payload.status).toBe("succeeded");

    const run = await getImageGeneratorRunDetail(id, ownerId, sink);
    expect(run?.failureCode).toBeNull();
    // The authored text survives byte for byte, and the trigger word is
    // appended after it — never merged into, replacing, or reworded around it.
    expect(run?.prompt).toBe(prompt);
    expect(run?.finalPrompt).toBe(`${prompt}\n\nkleinsig`);
    expect(captured[0]?.intent.resolvedLora).toMatchObject({ id: KLEIN_LORA_TRIGGER_ID, scale: 1 });
  });
});

// ---------------------------------------------------------------------------
// Generator-to-provider coverage: the seeded FLUX.1 Kontext Dev row (#574)
// ---------------------------------------------------------------------------

const KONTEXT_ID = "imgmdlfluxkontextdevaaaa";
const KONTEXT_SLUG = "black-forest-labs/flux-kontext-dev";
const KONTEXT_VERSION = "85723d503c17da3f9fd9cecfb9987a8bf60ef747fd8f68a25d7636f88260eb59";
/**
 * Compatible with the Kontext slug, so the LoRA library's own mechanical
 * checks (model, version, scale) all pass — the refusal this fixture proves
 * comes from the version declaring no LoRA input at all, never from the
 * library row itself being a bad fit.
 */
const KONTEXT_LORA_ID = "imgloraforkontextaaaaaaa";

describe.skipIf(!ready)("image generator over the seeded FLUX.1 Kontext Dev row", () => {
  /**
   * A renderer that answers with the version it was ASKED for, the same
   * pattern the klein block's own `stubVersionEchoingRenderer` uses — the
   * suite's shared stub returns a constant, which cannot tell a recorded pin
   * apart from a recorded answer.
   */
  function stubKontextRenderer(): void {
    setImageGeneratorRendererForTesting(async (request) => {
      captured.push(request);
      const requested = request.intent.versionId;
      const recordedVersionId = requested ?? null;
      return {
        ok: true,
        image: await testPngBuffer(),
        predictionId: "pred_kontext_1",
        executedVersionId: requested,
        attempt: {
          shape: null,
          modelId: KONTEXT_ID,
          modelSlug: KONTEXT_SLUG,
          profileId: "image-generator/run",
          task: "item",
          promptStrategy: "text_to_image_description",
          requestedVersionId: recordedVersionId,
          seed: null,
          appliedControls: {},
          droppedControls: [],
          sentReferenceRoles: [],
          predictionId: "pred_kontext_1",
          executedVersionId: recordedVersionId,
        },
      };
    });
  }

  /**
   * Read the `providerRequest` sub-record out of a stored run's effective
   * request, typed enough for a key-presence check `toMatchObject` cannot
   * express (proving a key is ABSENT, not merely undefined).
   */
  function providerRequestOf(meta: Record<string, unknown>): Record<string, unknown> {
    const effectiveRequest = meta["effectiveRequest"] as { providerRequest?: unknown } | undefined;
    const record = effectiveRequest?.providerRequest;
    return typeof record === "object" && record !== null ? (record as Record<string, unknown>) : {};
  }

  beforeAll(async () => {
    if (!ready) return;
    // Fail here rather than through a confusing refusal in each case: the row
    // comes from migration 0139, so a database that lacks it is unmigrated.
    const rows = await db().select({ id: imageModels.id }).from(imageModels).where(eq(imageModels.id, KONTEXT_ID));
    expect(rows, "migration 0139 must have seeded the FLUX.1 Kontext Dev row — re-run pnpm db:migrate").toHaveLength(
      1,
    );

    // Curated for the LoRA-refusal case. Planted delete-first like every other
    // global registry fixture in this suite.
    await db().delete(imageLoras).where(eq(imageLoras.id, KONTEXT_LORA_ID));
    await db()
      .insert(imageLoras)
      .values({
        id: KONTEXT_LORA_ID,
        label: "Kontext Fixture LoRA",
        locatorType: "https_url",
        locator: "https://example.test/kontext-style.safetensors",
        compatibleModelSlugs: [KONTEXT_SLUG],
        // Empty means "any version of a compatible slug" — the mechanical
        // checks all pass, so the refusal below is proven to come from the
        // version declaring no LoRA input, not from this fixture.
        compatibleVersionIds: [],
        defaultScale: 1,
        minimumScale: 0.5,
        maximumScale: 1.5,
        allowedTasks: ["scene"],
      });
  });

  afterAll(async () => {
    // Only the LoRA fixture — the seeded model row is migration 0139's, never
    // this suite's to remove.
    if (ready) await db().delete(imageLoras).where(eq(imageLoras.id, KONTEXT_LORA_ID));
  });

  it("runs on the seeded pin with one primary reference, sending a single-string input_image and the row's pinned advanced values", async () => {
    stubKontextRenderer();
    const referenceId = await seedReadyImage();
    const { id, sink } = await createRun({
      modelId: KONTEXT_ID,
      inputs: { primary: [{ imageId: referenceId }], dedicated: [] },
    });

    const payload = await runImageGeneratorRun(id, ownerId, sink);
    expect(payload.status).toBe("succeeded");

    const run = await getImageGeneratorRunDetail(id, ownerId, sink);
    // The pin travels INSIDE the intent, and it is this row's probed version.
    expect(captured[0]?.intent.versionId).toBe(KONTEXT_VERSION);
    expect(run?.requestedVersionId).toBe(KONTEXT_VERSION);
    expect(captured[0]?.intent.references.map((reference) => reference.role)).toEqual(["reference"]);
    // No adapter execution hint exists for this family
    // (packages/image-system/src/models/families/flux/kontext.ts), so the bench's own
    // numbers govern untouched.
    expect(captured[0]?.intent.executionPolicy).toEqual({
      startupBudgetMs: 8 * 60_000,
      renderBudgetMs: 3 * 60_000,
      maxStartupRetries: 1,
    });

    const row = await storedRow(id);
    const meta = imageMeta(row?.meta);
    expect(meta["effectiveRequest"]).toMatchObject({
      providerRequest: {
        // A SINGLE string, never the array phrasing `sanitizedProviderRequest`
        // (image-generator-provenance.ts) writes for a list-shaped reference
        // field — `input_image` is `reference_arity: "single"`, cap 1
        // (drizzle/0139_flux-kontext-dev.sql).
        input_image: "[image]",
        output_format: "webp",
        output_quality: 95,
        prompt: expect.stringContaining("lighthouse") as unknown as string,
      },
      shape: { mode: "provider_default" },
    });
    // No shape key at all: the provider's own `match_input_image` default
    // decides (docs/image-models/models/flux-kontext-dev.md §`match_input_image`
    // is a sentinel, not a ratio).
    expect(Object.hasOwn(providerRequestOf(meta), "aspect_ratio")).toBe(false);
  });

  it("sends explicit zero control values literally, proving zero travels distinctly from unset", async () => {
    stubKontextRenderer();
    const referenceId = await seedReadyImage();
    const { id, sink } = await createRun({
      modelId: KONTEXT_ID,
      inputs: { primary: [{ imageId: referenceId }], dedicated: [] },
      // Explicit zeros and the declared minimum step count — none of these
      // are `undefined`, so none may be silently dropped as unset.
      controls: { guidance: 0, steps: 4, seed: 0 },
    });

    const payload = await runImageGeneratorRun(id, ownerId, sink);
    expect(payload.status).toBe("succeeded");
    expect(imageMeta((await storedRow(id))?.meta)["effectiveRequest"]).toMatchObject({
      providerRequest: { guidance: 0, num_inference_steps: 4, seed: 0 },
    });
  });

  it("sends an explicitly chosen shape as its own ratio through the version's aspect_ratio field", async () => {
    stubKontextRenderer();
    const referenceId = await seedReadyImage();
    const { id, sink } = await createRun({
      modelId: KONTEXT_ID,
      inputs: { primary: [{ imageId: referenceId }], dedicated: [] },
      controls: { aspect: "3:4" },
    });

    const payload = await runImageGeneratorRun(id, ownerId, sink);
    expect(payload.status).toBe("succeeded");
    expect(imageMeta((await storedRow(id))?.meta)["effectiveRequest"]).toMatchObject({
      shape: { mode: "explicit", requestedAspect: "3:4", field: "aspect_ratio", value: "3:4" },
      providerRequest: { aspect_ratio: "3:4" },
    });
  });

  it("refuses prompt-only, before spend: this row can never generate without its required reference", async () => {
    stubKontextRenderer();
    const { id, sink } = await createRun({ modelId: KONTEXT_ID });

    await runImageGeneratorRun(id, ownerId, sink);

    const row = await storedRow(id);
    expect(row?.status).toBe("failed");
    expect(row?.failureCode).toBe(imageGeneratorDiagnosticCode("operation_unsupported"));
    expect(captured).toHaveLength(0);
  });

  it("refuses two primary references over the row's capacity of one, before spend", async () => {
    stubKontextRenderer();
    const first = await seedReadyImage();
    const second = await seedReadyImage();
    const { id, sink } = await createRun({
      modelId: KONTEXT_ID,
      inputs: { primary: [{ imageId: first }, { imageId: second }], dedicated: [] },
    });

    await runImageGeneratorRun(id, ownerId, sink);

    const row = await storedRow(id);
    expect(row?.status).toBe("failed");
    expect(row?.failureCode).toBe(imageGeneratorDiagnosticCode("capacity_exceeded"));
    expect(captured).toHaveLength(0);
  });

  it("refuses an out-of-range control before spend", async () => {
    stubKontextRenderer();
    const referenceId = await seedReadyImage();
    const { id, sink } = await createRun({
      modelId: KONTEXT_ID,
      inputs: { primary: [{ imageId: referenceId }], dedicated: [] },
      // Below the declared minimum of 4 (drizzle/0139_flux-kontext-dev.sql).
      controls: { steps: 3 },
    });

    await runImageGeneratorRun(id, ownerId, sink);

    const row = await storedRow(id);
    expect(row?.status).toBe("failed");
    // NOT the strict final gate (`providerInputViolations`,
    // packages/image-system/src/server/providers/replicate/strict-request.ts), which never sees this
    // value at all: the `steps` CONTROL binds `num_inference_steps` with the
    // same declared minimum, and `mapImageRenderControls`
    // (packages/image-system/src/core/capabilities/image-control-mapping.ts) drops an
    // out-of-range control as `invalid` before the payload is even built — its
    // own "drops an out-of-range value instead of clamping it" case pins
    // exactly this. `refusedDroppedControl` (image-generator-request.ts) turns
    // that drop into `control_refused`, naming the CONTROL Vesper knows it as
    // ("steps") rather than the provider field the strict gate would have
    // named ("num_inference_steps") had the value ever reached it.
    expect(row?.failureCode).toBe(imageGeneratorDiagnosticCode("control_refused"));
    expect(row?.error).toContain("steps");
    expect(captured).toHaveLength(0);
  });

  const unboundControlCases: { label: string; controls: ImageGeneratorControls }[] = [
    { label: "fast mode", controls: { fastMode: false } },
    { label: "a negative prompt", controls: { negativePrompt: "blurry" } },
    { label: "edit strength", controls: { editStrength: 0.5 } },
  ];
  it.each(unboundControlCases)(
    "refuses $label, which this version binds no field for, before spend",
    async ({ controls }) => {
      stubKontextRenderer();
      const referenceId = await seedReadyImage();
      const { id, sink } = await createRun({
        modelId: KONTEXT_ID,
        inputs: { primary: [{ imageId: referenceId }], dedicated: [] },
        controls,
      });

      await runImageGeneratorRun(id, ownerId, sink);

      const row = await storedRow(id);
      expect(row?.status).toBe("failed");
      expect(row?.failureCode).toBe(imageGeneratorDiagnosticCode("control_refused"));
      expect(captured).toHaveLength(0);
    },
  );

  it("accepts a declared non-reserved advanced input, replacing the row's stored default for this run", async () => {
    stubKontextRenderer();
    const referenceId = await seedReadyImage();
    const { id, sink } = await createRun({
      modelId: KONTEXT_ID,
      inputs: { primary: [{ imageId: referenceId }], dedicated: [] },
      providerInputs: { output_format: "png" },
    });

    const payload = await runImageGeneratorRun(id, ownerId, sink);
    expect(payload.status).toBe("succeeded");
    // `output_format` is the one non-reserved Advanced input this row declares
    // (drizzle/0139_flux-kontext-dev.sql); an admin value REPLACES the row's
    // stored `webp` default for this run — documented behavior, not a defect
    // (docs/image-models/models/flux-kontext-dev.md §Controls and raw
    // provider inputs).
    expect(imageMeta((await storedRow(id))?.meta)["effectiveRequest"]).toMatchObject({
      providerRequest: { output_format: "png" },
    });
  });

  it("refuses an advanced value outside the declared output_format enum, before spend", async () => {
    stubKontextRenderer();
    const referenceId = await seedReadyImage();
    const { id, sink } = await createRun({
      modelId: KONTEXT_ID,
      inputs: { primary: [{ imageId: referenceId }], dedicated: [] },
      providerInputs: { output_format: "gif" },
    });

    await runImageGeneratorRun(id, ownerId, sink);

    const row = await storedRow(id);
    expect(row?.failureCode).toBe(imageGeneratorDiagnosticCode("provider_input_rejected"));
    expect(row?.error).toContain("must be one of");
    expect(captured).toHaveLength(0);
  });

  const reservedBagCases: { rejects: string; providerInputs: Record<string, string | number | boolean>; detail: string }[] = [
    {
      // The safety toggle is application-owned in two ways at once: the
      // transport overwrites it with the deployment's own posture, and the
      // row pins it. Neither makes it settable per run.
      rejects: "the safety toggle",
      providerInputs: { disable_safety_checker: false },
      detail: "pinned by the model's reviewed configuration",
    },
    {
      rejects: "the pinned output quality",
      providerInputs: { output_quality: 50 },
      detail: "pinned by the model's reviewed configuration",
    },
    {
      // `input_image` is required and reserved on this version's own probed
      // descriptor — the owner-scoped picker is the only path to it.
      rejects: "the reference field",
      providerInputs: { input_image: "https://elsewhere.invalid/face.png" },
      detail: "owned by the render path",
    },
    {
      // `guidance` is both a normalized control binding and a reserved
      // descriptor on this version, so the raw bag may not reach it either.
      rejects: "the guidance control field",
      providerInputs: { guidance: 2 },
      detail: "owned by the render path",
    },
  ];
  it.each(reservedBagCases)(
    "refuses $rejects as a raw advanced value, before spend",
    async ({ providerInputs, detail }) => {
      stubKontextRenderer();
      const referenceId = await seedReadyImage();
      const { id, sink } = await createRun({
        modelId: KONTEXT_ID,
        inputs: { primary: [{ imageId: referenceId }], dedicated: [] },
        providerInputs,
      });

      await runImageGeneratorRun(id, ownerId, sink);

      const row = await storedRow(id);
      expect(row?.status).toBe("failed");
      expect(row?.failureCode).toBe(imageGeneratorDiagnosticCode("provider_input_rejected"));
      expect(row?.error).toContain(detail);
      expect(captured).toHaveLength(0);
    },
  );

  it("refuses a raw advanced value naming a field this version does not declare at all, before spend", async () => {
    // `lora_weights` belongs to the separate `flux-kontext-dev-lora` endpoint
    // and is absent from this version's `knownInputFields` and probed
    // provider-input descriptors alike, so the raw-bag gate
    // (`rejectedProviderInput`, image-generator-request.ts) defers it — an
    // unknown field is "validateProviderOverrides' refusal" by its own
    // comment — and the compile step drops it as `unknown_field`, which
    // `refusedDroppedControl` turns into `provider_input_rejected`. Asserted
    // by code only: which layer names the refusal is not the point.
    stubKontextRenderer();
    const referenceId = await seedReadyImage();
    const { id, sink } = await createRun({
      modelId: KONTEXT_ID,
      inputs: { primary: [{ imageId: referenceId }], dedicated: [] },
      providerInputs: { lora_weights: "https://example.test/x.safetensors" },
    });

    await runImageGeneratorRun(id, ownerId, sink);

    const row = await storedRow(id);
    expect(row?.status).toBe("failed");
    expect(row?.failureCode).toBe(imageGeneratorDiagnosticCode("provider_input_rejected"));
    expect(captured).toHaveLength(0);
  });

  it("refuses a curated LoRA selection before spend, on a version with no LoRA input at all", async () => {
    // The adapter composes no `loraFeature`
    // (packages/image-system/src/models/families/flux/kontext.ts), so this version
    // binds neither a weights nor a scale field. Which layer settles the
    // refusal — the mechanical LoRA evaluator's own `image_lora.*`
    // vocabulary, ahead of the render, or a later `image_generator.*` gate —
    // is deliberately not asserted here, only that nothing was spent.
    stubKontextRenderer();
    const referenceId = await seedReadyImage();
    const { id, sink } = await createRun({
      modelId: KONTEXT_ID,
      inputs: { primary: [{ imageId: referenceId }], dedicated: [] },
      controls: { lora: { id: KONTEXT_LORA_ID } },
    });

    await runImageGeneratorRun(id, ownerId, sink);

    const row = await storedRow(id);
    expect(row?.status).toBe("failed");
    expect(captured).toHaveLength(0);
  });

  it("passes the authored prompt through untouched — the adapter composes no preparePrompt", async () => {
    stubKontextRenderer();
    const referenceId = await seedReadyImage();
    const prompt = "Replace the overcast sky with a clear sunset; keep everything else unchanged.";
    const { id, sink } = await createRun({
      modelId: KONTEXT_ID,
      prompt,
      inputs: { primary: [{ imageId: referenceId }], dedicated: [] },
    });

    const payload = await runImageGeneratorRun(id, ownerId, sink);
    expect(payload.status).toBe("succeeded");
    expect(captured[0]?.intent.prompt).toBe(prompt);
  });
});

// ---------------------------------------------------------------------------
// The seeded Civitai Qwen Image 2.1 row (#660)
// ---------------------------------------------------------------------------

/**
 * Migration 0151 seeds this row. NOT planted by this suite — the same
 * evidence-through-migration pattern the klein and Kontext blocks above use:
 * the acceptance question is whether the migrated database's own bare-slug
 * row is selectable and runnable on the Generator bench, and a fixture copy
 * would answer a different question. `image-model-seeds.int.test.ts` owns the
 * row's own probe-shaped columns; this proves the Generator's cross-stack
 * machinery reaches them.
 *
 * The case below kills two defects at once: a curated `civitai_model_version`
 * library row silently failing to resolve to anything sendable, and this
 * lane's own edit-shape refusal (`civitaiQwen21Workflow`,
 * `apps/web/src/server/ai/civitai-qwen21-runtime.ts` — "a chosen output shape
 * on an edit is refused rather than recorded and not applied", fixed 2026-09-30)
 * tripping on the Generator's ordinary default of asking for none.
 */
const CIVITAI_QWEN21_ID = "imgmdlcivqwen21aaaaaaaa";
const CIVITAI_QWEN21_LORA_ID = "imgloracivqwen21compataa";
const CIVITAI_QWEN21_LORA_LOCATOR = "2222222";
/** Curated for a model this row never names — the #660 incompatible-slug case. */
const CIVITAI_QWEN21_LORA_INCOMPATIBLE_ID = "imgloracivqwen21incompaa";

describe.skipIf(!ready)("image generator over the seeded Civitai Qwen Image 2.1 row (#660)", () => {
  /**
   * A renderer that answers with the version it was ASKED for, the same
   * pattern the klein and Kontext blocks' own stubs use — the suite's shared
   * stub returns a constant, which cannot tell a recorded pin apart from a
   * recorded answer.
   */
  function stubCivitaiQwen21Renderer(): void {
    setImageGeneratorRendererForTesting(async (request) => {
      captured.push(request);
      const requested = request.intent.versionId;
      const recordedVersionId = requested ?? null;
      return {
        ok: true,
        image: await testPngBuffer(),
        predictionId: "pred_civitai_qwen21_1",
        executedVersionId: requested,
        attempt: {
          shape: null,
          modelId: CIVITAI_QWEN21_ID,
          modelSlug: CIVITAI_QWEN_IMAGE_21_SLUG,
          profileId: "image-generator/run",
          task: "item",
          promptStrategy: "text_to_image_description",
          requestedVersionId: recordedVersionId,
          seed: null,
          appliedControls: {},
          droppedControls: [],
          sentReferenceRoles: [],
          predictionId: "pred_civitai_qwen21_1",
          executedVersionId: recordedVersionId,
        },
      };
    });
  }

  beforeAll(async () => {
    if (!ready) return;
    // Fail here rather than through a confusing refusal in each case: the row
    // comes from migration 0151, so a database that lacks it is unmigrated.
    const rows = await db()
      .select({ id: imageModels.id })
      .from(imageModels)
      .where(eq(imageModels.id, CIVITAI_QWEN21_ID));
    expect(
      rows,
      "migration 0151 must have seeded the Civitai Qwen Image 2.1 row — re-run pnpm db:migrate",
    ).toHaveLength(1);

    // Curated for this LoRA arm specifically. Planted delete-first like every
    // other global registry fixture in this suite.
    await db()
      .delete(imageLoras)
      .where(inArray(imageLoras.id, [CIVITAI_QWEN21_LORA_ID, CIVITAI_QWEN21_LORA_INCOMPATIBLE_ID]));
    await db()
      .insert(imageLoras)
      .values([
        {
          id: CIVITAI_QWEN21_LORA_ID,
          label: "Civitai Qwen 2.1 Fixture LoRA",
          locatorType: "civitai_model_version",
          locator: CIVITAI_QWEN21_LORA_LOCATOR,
          compatibleModelSlugs: [CIVITAI_QWEN_IMAGE_21_SLUG],
          // Pinned to the hosted checkpoint's own version — this lane's
          // identity IS its `probed_version_id` rather than a `version`
          // selected per request.
          compatibleVersionIds: [CIVITAI_QWEN_IMAGE_21_VERSION_ID],
          defaultScale: 0.8,
          minimumScale: 0.5,
          maximumScale: 1,
          allowedTasks: ["scene"],
        },
        {
          // Same lane, same scale band — curated for a slug this row never
          // names, so the mechanical `compatibleModelSlugs` gate
          // (`evaluateImageLoraForRender`,
          // packages/image-system/src/core/loras/image-loras.ts) is the only thing
          // the refusal case below can be testing.
          id: CIVITAI_QWEN21_LORA_INCOMPATIBLE_ID,
          label: "Civitai Qwen 2.1 Fixture LoRA (wrong model)",
          locatorType: "civitai_model_version",
          locator: "3333333",
          compatibleModelSlugs: ["civitai/some-other-checkpoint"],
          compatibleVersionIds: [],
          defaultScale: 0.8,
          minimumScale: 0.5,
          maximumScale: 1,
          allowedTasks: ["scene"],
        },
      ]);
  });

  afterAll(async () => {
    // Only the LoRA fixtures — the seeded model row is migration 0151's, never
    // this suite's to remove.
    if (ready) {
      await db()
        .delete(imageLoras)
        .where(inArray(imageLoras.id, [CIVITAI_QWEN21_LORA_ID, CIVITAI_QWEN21_LORA_INCOMPATIBLE_ID]));
    }
  });

  it("runs a curated LoRA at its chosen scale through the edit lane, two references, no chosen shape (#660)", async () => {
    stubCivitaiQwen21Renderer();
    const first = await seedReadyImage();
    const second = await seedReadyImage();
    const prompt = "A weathered sea captain studying charts by lantern light.";
    const { id, sink } = await createRun({
      modelId: CIVITAI_QWEN21_ID,
      prompt,
      inputs: { primary: [{ imageId: first }, { imageId: second }], dedicated: [] },
      controls: { lora: { id: CIVITAI_QWEN21_LORA_ID, scale: 0.8 } },
    });

    const payload = await runImageGeneratorRun(id, ownerId, sink);
    expect(payload.status).toBe("succeeded");

    // The exact address `compileProfileRenderPlan`
    // (packages/image-system/src/core/render-kernel/compile-profile-plan.ts) copies
    // verbatim into `controlInput.civitai_lora_version` — the field this row's
    // `advancedCapabilities.controls.loraWeights` binds
    // (drizzle/0151_civitai-qwen-image-2-1.sql) — is exactly what
    // `resolveImageLoraArtifactLocator` builds for a `civitai_model_version`
    // locator. Proven on the intent rather than the persisted record: the AIR
    // string Civitai's wire format actually needs is only built inside
    // `runCivitaiLane`, which this stubbed renderer never reaches.
    expect(captured[0]?.intent.resolvedLora).toMatchObject({
      id: CIVITAI_QWEN21_LORA_ID,
      locator: resolveImageLoraArtifactLocator({
        locatorType: "civitai_model_version",
        locator: CIVITAI_QWEN21_LORA_LOCATOR,
      }),
      scale: 0.8,
    });
    expect(captured[0]?.intent.references).toHaveLength(2);
    // Raw, unrewritten: this family composes no `preparePrompt`
    // (packages/image-system/src/models/families/qwen/image-2-1.ts).
    expect(captured[0]?.intent.prompt).toBe(prompt);

    const run = await getImageGeneratorRunDetail(id, ownerId, sink);
    expect(run?.failureCode).toBeNull();
    const effectiveRequest = imageMeta((await storedRow(id))?.meta)["effectiveRequest"] as
      | { appliedControls?: Record<string, unknown>; primaryInputs?: unknown[]; providerRequest?: unknown }
      | undefined;
    expect(effectiveRequest?.appliedControls).toMatchObject({ lora: { id: CIVITAI_QWEN21_LORA_ID, scale: 0.8 } });
    expect(effectiveRequest?.primaryInputs).toHaveLength(2);
    expect(effectiveRequest?.providerRequest).toMatchObject({
      prompt, operation: "editImage", images: "[2 images]", currencies: ["yellow"], upgradeMode: "manual",
    });
    expect(effectiveRequest?.providerRequest).not.toHaveProperty("externalId");
    // Keep the numeric model setting, not the private workflow's array of steps.
    expect(effectiveRequest?.providerRequest).toHaveProperty("steps", 40);
    expect(effectiveRequest?.providerRequest).not.toHaveProperty("loraAirResolution");
  });

  it("refuses a curated LoRA whose library row does not name this slug, before spend (#660)", async () => {
    // The mechanical `compatibleModelSlugs` gate (`evaluateImageLoraForRender`,
    // packages/image-system/src/core/loras/image-loras.ts) runs before any render —
    // a mis-curated row must never reach the renderer under a record naming a
    // LoRA that was never sent.
    stubCivitaiQwen21Renderer();
    const first = await seedReadyImage();
    const second = await seedReadyImage();
    const { id, sink } = await createRun({
      modelId: CIVITAI_QWEN21_ID,
      inputs: { primary: [{ imageId: first }, { imageId: second }], dedicated: [] },
      controls: { lora: { id: CIVITAI_QWEN21_LORA_INCOMPATIBLE_ID, scale: 0.8 } },
    });

    await runImageGeneratorRun(id, ownerId, sink);

    const row = await storedRow(id);
    expect(row?.status).toBe("failed");
    expect(row?.failureCode).toBe("image_lora.incompatible");
    expect(captured).toHaveLength(0);
  });

  it("honors an explicit shape on an edit by cropping locally, rather than refusing it (#663)", async () => {
    // Falsified against the pre-#663 guard: `plannedShapeInput` resolves this
    // lane's edit to no aspect key at all (`imageModelEditSizesFromReference`,
    // `chooseDimensions`), and the guard used to read that "no shape" answer as
    // the operator's own explicit pick being silently substituted — refusing
    // `control_refused` even though "3:4" is one of this version's own declared
    // members. The exemption for a null `plannedShape.value` on an edit is what
    // this case proves: the run succeeds, sends no provider shape field, and
    // records the pick as a local crop target instead.
    stubCivitaiQwen21Renderer();
    const first = await seedReadyImage();
    const second = await seedReadyImage();
    const { id, sink } = await createRun({
      modelId: CIVITAI_QWEN21_ID,
      inputs: { primary: [{ imageId: first }, { imageId: second }], dedicated: [] },
      controls: { aspect: "3:4" },
    });

    const payload = await runImageGeneratorRun(id, ownerId, sink);

    expect(payload.status).toBe("succeeded");
    const row = await storedRow(id);
    expect(row?.failureCode).toBeNull();
    const effectiveRequest = imageMeta(row?.meta)["effectiveRequest"] as
      | { shape?: Record<string, unknown>; postprocess?: Record<string, unknown> }
      | undefined;
    // No aspect field was sent: the request names "3:4", the edit carried only
    // the lane's `resolution` pixel budget (1024 at the default 1K tier) — the
    // field the sent-shape record names for a 2.1 edit — and nothing was
    // expected back, so the pick is applied afterwards by a local crop.
    expect(effectiveRequest?.shape).toMatchObject({
      mode: "explicit",
      requestedAspect: "3:4",
      field: "resolution",
      value: 1024,
      expectedAspect: null,
    });
    // `willCrop` (`image-generator-provenance.ts`) fires because the aspect was
    // requested but nothing was sent to reach it: the pick is honored by a
    // postprocess crop toward the ratio instead.
    expect(effectiveRequest?.postprocess).toEqual({ cropTarget: 3 / 4 });
  });
});

// ---------------------------------------------------------------------------
// Recovering a paid bench output (#682/#686)
// ---------------------------------------------------------------------------

const RECOVERY_BLOB_ID = "civitai-blob-generator-recovery";
const RECOVERY_UNDELIVERED_ERROR = "Civitai output download failed (civitai_output_undelivered; retry=reconcile)";

/** The attempt record one Civitai pass of the recovery suite's fixture run carries. */
function civitaiRecoveryAttempt(
  patch: Pick<ResolvedImageAttempt, "predictionId"> & Pick<Partial<ResolvedImageAttempt>, "undeliveredOutputId">,
): ResolvedImageAttempt {
  return {
    shape: null,
    modelId: CIVITAI_QWEN21_ID,
    modelSlug: CIVITAI_QWEN_IMAGE_21_SLUG,
    profileId: "image-generator/run",
    task: "item",
    promptStrategy: "text_to_image_description",
    requestedVersionId: null,
    seed: null,
    appliedControls: {},
    droppedControls: [],
    sentReferenceRoles: [],
    executedVersionId: null,
    ...patch,
  };
}

/**
 * A renderer whose passes answer in order: `"ok"` stores an image, exactly as
 * every other Civitai pass in this suite does; `"undelivered"` fails the way
 * a real render that succeeded and was billed, but never delivered its
 * output, does (#682) — `attempt.undeliveredOutputId` is what the settle
 * loop records onto `meta.outputs`. A `"refused"` pass returns without creating
 * a provider prediction.
 */
function stubCivitaiRecoveryRenderer(passes: readonly ("ok" | "undelivered" | "refused")[]): void {
  let pass = 0;
  setImageGeneratorRendererForTesting(async (request) => {
    captured.push(request);
    const outcome = passes[pass] ?? "ok";
    pass += 1;
    const predictionId = `pred_generator_recovery_${String(pass)}`;
    if (outcome === "refused") {
      return { ok: false, error: "The first pass was refused before submission", submission: "not_sent" };
    }
    if (outcome === "undelivered") {
      return {
        ok: false,
        error: RECOVERY_UNDELIVERED_ERROR,
        predictionId,
        attempt: civitaiRecoveryAttempt({ predictionId, undeliveredOutputId: RECOVERY_BLOB_ID }),
      };
    }
    return {
      ok: true,
      image: await testPngBuffer(),
      predictionId,
      attempt: civitaiRecoveryAttempt({ predictionId }),
    };
  });
}

/** This owner's hidden `generator_output` rows, for counting how many copies a race left behind. */
async function ownedGeneratorOutputRows(): Promise<{ id: string }[]> {
  return db()
    .select({ id: images.id })
    .from(images)
    .where(and(eq(images.ownerId, ownerId), eq(images.kind, "generator_output")));
}

describe.skipIf(!ready)("recovering a paid Civitai bench output (#682/#686)", () => {
  it("stores the failed pass's paid receipt privately and projects only its recovery offer", async () => {
    stubCivitaiRecoveryRenderer(["ok", "undelivered", "ok"]);
    const { id, sink } = await createRun({ modelId: CIVITAI_QWEN21_ID, controls: { imageCount: 3 } });

    const payload = await runImageGeneratorRun(id, ownerId, sink);
    expect(payload.status).toBe("succeeded");

    const storedOutputs = imageGeneratorRunOutputs(imageMeta((await storedRow(id))?.meta).outputs);
    expect(storedOutputs.map((output) => output.undeliveredOutputId)).toEqual([null, RECOVERY_BLOB_ID, null]);
    const run = await getImageGeneratorRunDetail(id, ownerId, sink);
    if (!run) throw new Error("The owner could not read the settled run");
    const outputs = imageGeneratorRunOutputsOf(run);
    expect(outputs.map((output) => output.recoverable)).toEqual([false, true, false]);
    expect(outputs.map((output) => output.undeliveredOutputId)).toEqual([null, null, null]);
    expect(JSON.stringify(run)).not.toContain(RECOVERY_BLOB_ID);
  });

  it("retries a failed local save of a paid output without a new render, keeping the original failure", async () => {
    stubCivitaiRecoveryRenderer(["undelivered"]);
    const { id, sink } = await createRun({ modelId: CIVITAI_QWEN21_ID });
    const payload = await runImageGeneratorRun(id, ownerId, sink);
    expect(payload.status).toBe("failed");

    const before = await storedRow(id);
    expect(before?.status).toBe("failed");
    expect(before?.resultImageId).toBeNull();
    const originalFailureCode = before?.failureCode ?? null;
    expect(originalFailureCode).toBe(imageGeneratorDiagnosticCode("render_failed"));
    const paidOutput = { workflowId: "pred_generator_recovery_1", blobId: RECOVERY_BLOB_ID };
    expect(imageMeta(before?.meta).attempt).toMatchObject({
      predictionId: paidOutput.workflowId,
      undeliveredOutputId: paidOutput.blobId,
    });
    const recovery = () => recoverOutputRoute(
      apiRequest(`/api/admin/self/image-generator/runs/${id}/outputs/1/recover`, { method: "POST" }),
      routeCtx({ runId: id, index: "1" }),
    );
    const foreign = await withAuthUser(authState, { id: otherOwnerId }, recovery);
    expect(foreign.status).toBe(404);
    expect(mockRecoverCivitaiOutput).not.toHaveBeenCalled();

    mockRecoverCivitaiOutput.mockResolvedValue({ ok: true, image: await testPngBuffer(900, 1000) });
    const blockedStorage = await withTempDataRoot("vesper-generator-recovery-write-failure");
    try {
      await fs.writeFile(imagesDirectoryPath(), "Blocks writes to the images directory");
      expect(await expectJson<{ error: { code: string } }>(await recovery(), 409)).toMatchObject({
        error: { code: "unavailable" },
      });
      expect(await ownedGeneratorOutputRows()).toHaveLength(0);
      expect(await storedRow(id)).toEqual(before);
    } finally {
      await blockedStorage.cleanup();
    }
    const offer = await getImageGeneratorRunDetail(id, ownerId, sink);
    expect(imageGeneratorRunOutputsOf({ result: offer?.result ?? null })[0]?.recoverable).toBe(true);
    expect(offer?.attempt?.predictionId).toBe(paidOutput.workflowId);
    expect(JSON.stringify(offer)).not.toContain(RECOVERY_BLOB_ID);

    const result = await expectJson<{ run: ImageGeneratorRun }>(await recovery(), 200);
    expect(captured).toHaveLength(1);
    expect(await expectJson<{ error: { code: string } }>(await recovery(), 409)).toMatchObject({
      error: { code: "ineligible" },
    });
    expect(mockRecoverCivitaiOutput.mock.calls).toEqual([[paidOutput], [paidOutput]]);
    expect(result.run.status).toBe("succeeded");
    expect(result.run.failureCode).toBeNull();
    const imageId = result.run.resultImageId;
    if (imageId === null) throw new Error("The recovered run did not point to its saved image");
    const [recoveredOutput] = imageGeneratorRunOutputsOf(result.run);
    expect(recoveredOutput?.imageId).toBe(imageId);
    expect(recoveredOutput?.recoverable).toBe(false);
    expect(recoveredOutput?.recoveredAt).not.toBeNull();
    expect(JSON.stringify(result.run)).not.toContain(RECOVERY_BLOB_ID);

    const [asset] = await db().select().from(images).where(eq(images.id, imageId)).limit(1);
    if (!asset) throw new Error("The recovered image row is missing");
    expect(asset).toMatchObject({
      ownerId, kind: "generator_output", status: "ready", meta: { width: 900, height: 1000 },
    });
    expect((await readImageBytes(asset))?.byteLength).toBeGreaterThan(0);

    const after = await storedRow(id);
    const recoveries = imageMeta(after?.meta).recoveries;
    expect(Array.isArray(recoveries)).toBe(true);
    expect(recoveries).toMatchObject([
      { index: 1, ...paidOutput, previous: { status: "failed", failureCode: originalFailureCode } },
    ]);
  });

  it("recovers one failed pass inside a fan-out, keeping the run's first result image", async () => {
    stubCivitaiRecoveryRenderer(["ok", "undelivered", "ok"]);
    const { id, sink } = await createRun({ modelId: CIVITAI_QWEN21_ID, controls: { imageCount: 3 } });
    const payload = await runImageGeneratorRun(id, ownerId, sink);
    expect(payload.status).toBe("succeeded");
    const settled = await getImageGeneratorRunDetail(id, ownerId, sink);
    const firstResultImageId = settled?.resultImageId ?? null;
    expect(firstResultImageId).not.toBeNull();

    mockRecoverCivitaiOutput.mockResolvedValue({ ok: true, image: await testPngBuffer(600, 800) });
    const result = await recoverImageGeneratorOutput({ runId: id, ownerId, index: 2 });

    expect(result.status).toBe("recovered");
    if (result.status !== "recovered") return;
    expect(result.run.status).toBe("succeeded");
    // Unchanged: the run already had a first stored image through pass one,
    // so recovering pass two's output never touches the thumbnail pointer.
    expect(result.run.resultImageId).toBe(firstResultImageId);
    expect(result.run.result).toMatchObject({ submission: "confirmed", predictionId: settled?.predictionId });
    const [outputOne, outputTwo, outputThree] = imageGeneratorRunOutputsOf({ result: result.run.result ?? null });
    expect(outputOne?.imageId).toBe(firstResultImageId);
    expect(outputTwo?.imageId).not.toBeNull();
    expect(outputTwo?.recoverable).toBe(false);
    expect(outputThree?.imageId).not.toBeNull();
  });

  // PROTECTS: a fan-out where every pass failed never ends up with
  // `resultImageId` naming the recovered pass while `predictionId` still
  // names the untouched first one — the same "two stories about one render"
  // split `settleGeneratorRender` itself avoids (`image-generator-settle.ts`).
  it("moves predictionId to the recovered pass's own workflow when every pass in a fan-out failed", async () => {
    stubCivitaiRecoveryRenderer(["undelivered", "undelivered"]);
    const { id, sink } = await createRun({ modelId: CIVITAI_QWEN21_ID, controls: { imageCount: 2 } });
    const payload = await runImageGeneratorRun(id, ownerId, sink);
    expect(payload.status).toBe("failed");

    const before = await storedRow(id);
    expect(before?.resultImageId).toBeNull();
    expect(before?.predictionId).toBe("pred_generator_recovery_1");

    mockRecoverCivitaiOutput.mockResolvedValue({ ok: true, image: await testPngBuffer(600, 800) });
    const result = await recoverImageGeneratorOutput({ runId: id, ownerId, index: 2 });

    expect(result.status).toBe("recovered");
    if (result.status !== "recovered") return;
    expect(result.run.status).toBe("succeeded");
    expect(result.run.resultImageId).not.toBeNull();
    // The column now names the SAME pass `resultImageId` does — the
    // recovered second pass — never the still-unrecovered first one it
    // pointed to before this recovery.
    expect(result.run.predictionId).toBe("pred_generator_recovery_2");
    const [, secondOutput] = imageGeneratorRunOutputsOf({ result: result.run.result ?? null });
    expect(secondOutput?.imageId).toBe(result.run.resultImageId);
    // `attempt` is untouched: it is still pass one's own account, exactly as
    // the original settle wrote it, never reassigned to the recovered pass.
    expect(result.run.attempt?.predictionId).toBe("pred_generator_recovery_1");
  });

  it("promotes the recovered result after an earlier pass was refused before submission", async () => {
    stubCivitaiRecoveryRenderer(["refused", "undelivered"]);
    const { id, sink } = await createRun({ modelId: CIVITAI_QWEN21_ID, controls: { imageCount: 2 } });
    expect((await runImageGeneratorRun(id, ownerId, sink)).status).toBe("failed");
    const before = await storedRow(id);
    const originalResult = imageMeta(before?.meta).result;
    expect(originalResult).toMatchObject({ submission: "not_sent", spent: false, predictionId: null });

    mockRecoverCivitaiOutput.mockResolvedValue({ ok: true, image: await testPngBuffer(600, 800) });
    const result = await recoverImageGeneratorOutput({ runId: id, ownerId, index: 2 });

    if (result.status !== "recovered") throw new Error("Expected the second pass to be recovered");
    expect(result.run.status).toBe("succeeded");
    expect(result.run.resultImageId).not.toBeNull();
    expect(result.run.result).toMatchObject({
      submission: "confirmed", spent: true, predictionId: "pred_generator_recovery_2",
      outputDimensions: { width: 600, height: 800 },
    });
    const [first, second] = imageGeneratorRunOutputsOf(result.run);
    expect(first).toMatchObject({ submission: "not_sent", imageId: null, failureCode: before?.failureCode });
    expect(second).toMatchObject({ submission: "confirmed", imageId: result.run.resultImageId });
    expect(imageMeta((await storedRow(id))?.meta).recoveries).toMatchObject([
      { index: 2, previous: { failureCode: before?.failureCode, error: before?.error, result: originalResult } },
    ]);
    expect(captured).toHaveLength(2);
  });

  it("withdraws the offer on a permanent fetch failure, after which it answers expired with no further fetch", async () => {
    stubCivitaiRecoveryRenderer(["undelivered"]);
    const { id, sink } = await createRun({ modelId: CIVITAI_QWEN21_ID });
    await runImageGeneratorRun(id, ownerId, sink);

    mockRecoverCivitaiOutput.mockResolvedValue({ ok: false, permanent: true, error: "the blob is no longer available" });
    const result = await recoverImageGeneratorOutput({ runId: id, ownerId, index: 1 });
    expect(result.status).toBe("expired");

    const run = await getImageGeneratorRunDetail(id, ownerId, sink);
    expect(run?.status).toBe("failed");
    const [output] = imageGeneratorRunOutputsOf({ result: run?.result ?? null });
    expect(output?.recoverable).toBe(false);
    expect(output?.imageId).toBeNull();

    mockRecoverCivitaiOutput.mockClear();
    const again = await recoverImageGeneratorOutput({ runId: id, ownerId, index: 1 });
    expect(again.status).toBe("expired");
    expect(mockRecoverCivitaiOutput).not.toHaveBeenCalled();
  });

  it("answers busy for a run that is pending or running", async () => {
    const pending = await createRun({ modelId: CIVITAI_QWEN21_ID });
    expect((await recoverImageGeneratorOutput({ runId: pending.id, ownerId, index: 1 })).status).toBe("busy");

    const running = await createRun({ modelId: CIVITAI_QWEN21_ID });
    const claimed = await claimGeneratorRun(running.id, ownerId);
    expect(claimed?.status).toBe("running");
    expect((await recoverImageGeneratorOutput({ runId: running.id, ownerId, index: 1 })).status).toBe("busy");
  });

  it("installs once when two recoveries race on the same failed output", async () => {
    stubCivitaiRecoveryRenderer(["undelivered"]);
    const { id, sink } = await createRun({ modelId: CIVITAI_QWEN21_ID });
    await runImageGeneratorRun(id, ownerId, sink);

    mockRecoverCivitaiOutput.mockResolvedValue({ ok: true, image: await testPngBuffer(600, 800) });
    const [first, second] = await Promise.all([
      recoverImageGeneratorOutput({ runId: id, ownerId, index: 1 }),
      recoverImageGeneratorOutput({ runId: id, ownerId, index: 1 }),
    ]);

    expect(first.status).toBe("recovered");
    expect(second.status).toBe("recovered");

    const run = await getImageGeneratorRunDetail(id, ownerId, sink);
    const [output] = imageGeneratorRunOutputsOf({ result: run?.result ?? null });
    expect(output?.imageId).not.toBeNull();
    // The race's loser discarded its own unused copy — only the winner's
    // hidden output survives.
    expect(await ownedGeneratorOutputRows()).toHaveLength(1);
  });

  it("deletes the recovered output along with its run", async () => {
    stubCivitaiRecoveryRenderer(["undelivered"]);
    const { id, sink } = await createRun({ modelId: CIVITAI_QWEN21_ID });
    await runImageGeneratorRun(id, ownerId, sink);

    mockRecoverCivitaiOutput.mockResolvedValue({ ok: true, image: await testPngBuffer(600, 800) });
    const result = await recoverImageGeneratorOutput({ runId: id, ownerId, index: 1 });
    expect(result.status).toBe("recovered");
    if (result.status !== "recovered") return;
    const recoveredImageId = result.run.resultImageId;
    expect(recoveredImageId).not.toBeNull();

    const deleteResult = await deleteImageGeneratorRun(id, ownerId);
    expect(deleteResult).toEqual({ deleted: true, outputImagesRemoved: 1 });
    expect(await ownedGeneratorOutputRows()).toHaveLength(0);
  });

  it("projects recoverable true for a live offer and false once recovered", async () => {
    stubCivitaiRecoveryRenderer(["undelivered"]);
    const { id, sink } = await createRun({ modelId: CIVITAI_QWEN21_ID });
    await runImageGeneratorRun(id, ownerId, sink);

    const before = await getImageGeneratorRunDetail(id, ownerId, sink);
    const [beforeOutput] = imageGeneratorRunOutputsOf({ result: before?.result ?? null });
    expect(beforeOutput?.recoverable).toBe(true);

    mockRecoverCivitaiOutput.mockResolvedValue({ ok: true, image: await testPngBuffer(600, 800) });
    const result = await recoverImageGeneratorOutput({ runId: id, ownerId, index: 1 });
    expect(result.status).toBe("recovered");
    if (result.status !== "recovered") return;
    const [afterOutput] = imageGeneratorRunOutputsOf({ result: result.run.result ?? null });
    expect(afterOutput?.recoverable).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// Vesper's reviewed settings on the bench (#244)
// ---------------------------------------------------------------------------

/**
 * The synthetic bench profile is now the ONLY way Vesper's reviewed corrections
 * for a known model reach a Generator run: the slug-keyed rewrite of the model
 * row's `extraInput` that used to run at the transport boundary is gone
 * (`packages/image-system` `withReviewedProfileDefaults` replaces it, seeded into
 * `imageGeneratorProfile`).
 *
 * Two defects live here and nowhere else, because both functions are private to
 * `image-generator-request.ts` and its only export is database-backed:
 *
 * 1. SEEDING REMOVED OR NEVER APPLIED. The bench then renders a reviewed model
 *    on the wrapper's own defaults — a 512-square at four-fifths identity
 *    strength for PuLID — and the run's record names a configuration production
 *    never uses. Nothing else fails.
 * 2. THE DROP GATE. Seeding brings `resolution: "custom"`, the GATE that makes
 *    the width/height pair a request rather than a leftover. No probed version
 *    binds a tier field for it, so it drops on every reviewed model there is —
 *    and before the `{seedPolicy, resolution}` exemption, `refusedDroppedControl`
 *    turned every such drop into `control_refused` and no bench run on a reviewed
 *    model could start at all.
 */
describe.skipIf(!ready)("image generator runs on a reviewed model", () => {
  it("sends the model's reviewed settings without the operator naming one", async () => {
    stubSuccessfulRenderer();
    const { id, sink } = await createRun({ modelId: REVIEWED_MODEL_ID });

    const payload = await runImageGeneratorRun(id, ownerId, sink);

    // Succeeded, not refused: the seeded `resolution: "custom"` drops for want
    // of a tier binding on every reviewed model, and that drop is the gate, not
    // a refusal.
    expect(payload.status).toBe("succeeded");
    expect((await storedRow(id))?.failureCode).toBeNull();
    // Both channels of the reviewed policy, read off the record of what was
    // sent: the normalized controls through this version's own probed bindings,
    // and the two raw overrides the control vocabulary has no word for.
    expect(imageMeta((await storedRow(id))?.meta)["effectiveRequest"]).toMatchObject({
      providerRequest: { cfg: 7, width: 832, height: 1216, method: "fidelity", face_weight: 1 },
    });
  });

  it("refuses a raw advanced value that would land on a reviewed field", async () => {
    // `cfg` is not on this row's `extraInput`; it is the field the reviewed
    // `guidance` occupies on THIS version's probed binding. The bag is written
    // last, so accepting it would replace the reviewed 7 while the run's record
    // still named the reviewed policy as the reason for the number.
    stubSuccessfulRenderer();
    const { id, sink } = await createRun({ modelId: REVIEWED_MODEL_ID, providerInputs: { cfg: 3 } });

    await runImageGeneratorRun(id, ownerId, sink);

    const row = await storedRow(id);
    expect(row?.failureCode).toBe(imageGeneratorDiagnosticCode("provider_input_rejected"));
    expect(row?.error).toContain("pinned by the model's reviewed configuration");
    expect(captured).toHaveLength(0);
  });
});
