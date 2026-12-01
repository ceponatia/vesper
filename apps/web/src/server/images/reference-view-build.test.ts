import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ImageLoraRenderBinding } from "@vesper/image-system/server";
import {
  type ImageModel,
  imageModelProfileSchema,
  imageModelSchema,
  type ResolvedImageProfile,
} from "@vesper/image-system";
import { CIVITAI_QWEN_IMAGE_21_SLUG } from "@vesper/image-system/catalog";
import {
  allReferenceViews,
  referenceViewAngles,
  referenceViewUpstream,
  referenceViewUpstreamBinding,
  type ReferenceView,
} from "@/contracts";
import { DiagnosticCollector } from "@/contracts/diagnostics";
import { INITIAL_REFERENCE_PROFILE, REFERENCE_MODEL_SLUG } from "@/contracts/images/image-workflow-defaults";
import { INTIMATE_SCENE_LORA_ID, INTIMATE_SCENE_LORA_MODEL_SLUG } from "@/contracts/images/intimate-scene-lora";
import {
  identityCandidateFixture as candidate,
  identityProvenanceFixture as record,
  laneProbeProfile,
  resolvedImageProfileFixture,
} from "@/server/test-support";

/*
 * The lane cases further down drive `buildReferenceViews` with its IO mocked:
 * the database, the reference-view store, the consumable-view seam, the
 * wardrobe read, the profile resolver, the identity pack, the prompt compiler,
 * the pipeline shell and the render seam. The intimate route itself (`nsfw-lora.ts`) and the plan's age
 * gate run for real; the route's two IO collaborators — the model registry and
 * the LoRA library — are mocked where they live. The fan-out cases directly
 * below touch none of this.
 */
vi.mock("../ai", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../ai")>();
  return {
    ...actual,
    isDemoMode: vi.fn(() => false),
    hasAnyImageProvider: vi.fn(() => true),
    hasImageProviderForModel: vi.fn(() => true),
  };
});
vi.mock("../db", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../db")>();
  return { ...actual, db: vi.fn() };
});
vi.mock("./reference-view-store", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./reference-view-store")>();
  return {
    ...actual,
    readAcceptedPortraitSource: vi.fn(),
    reserveReferenceViewForBuild: vi.fn(),
    finalizeReferenceView: vi.fn(),
    failReferenceView: vi.fn(),
  };
});
vi.mock("./body-reference-store", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./body-reference-store")>();
  return { ...actual, loadBodyReferencesForBuild: vi.fn() };
});
vi.mock("./reference-view-consume", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./reference-view-consume")>();
  return { ...actual, loadConsumableReferenceView: vi.fn() };
});
vi.mock("./avatar", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./avatar")>();
  return { ...actual, loadDefaultWardrobeWithRevisions: vi.fn() };
});
vi.mock("./image-provider-tasks", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./image-provider-tasks")>();
  return { ...actual, cleanupImageProviderTasks: vi.fn() };
});
vi.mock("./image-workflow-defaults", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./image-workflow-defaults")>();
  return { ...actual, loadReferenceOverrides: vi.fn(async () => new Map([["reference", null]])) };
});
vi.mock("./model-profiles", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./model-profiles")>();
  return { ...actual, resolveImageProfileForTask: vi.fn() };
});
vi.mock("./identity-pack-consume", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./identity-pack-consume")>();
  return { ...actual, identityPackRenderReferences: vi.fn() };
});
vi.mock("./character-prompt-program", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./character-prompt-program")>();
  return { ...actual, buildCharacterPromptProgram: vi.fn() };
});
vi.mock("./portrait-image-system", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./portrait-image-system")>();
  return { ...actual, runPortraitEdit: vi.fn() };
});
vi.mock("./assets", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./assets")>();
  return { ...actual, runImagePipeline: vi.fn() };
});
vi.mock("./asset-deletion", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./asset-deletion")>();
  return { ...actual, deleteOwnedImage: vi.fn() };
});
vi.mock("./models", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./models")>();
  return { ...actual, loadImageModels: vi.fn() };
});
vi.mock("./image-loras", () => ({ resolveImageLoraForRender: vi.fn() }));
vi.mock("@/server/log", () => ({
  log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
  logDiagnostics: vi.fn(),
}));

import { qualifiedImageModelIdentity } from "../ai";
import { db } from "../db";
import type { ImageRow } from "./asset-storage";
import { runImagePipeline, type ImagePipelineOptions } from "./assets";
import { loadDefaultWardrobeWithRevisions } from "./avatar";
import { loadBodyReferencesForBuild, type LoadedBodyReference } from "./body-reference-store";
import {
  buildCharacterPromptProgram,
  type CharacterPromptProgram,
  isCharacterPromptCompiled,
  IMAGE_CHARACTER_PROMPT_NON_ADULT_EXPOSED,
} from "./character-prompt-program";
import { identityPackRenderReferences, type IdentityPackRenderReferencesResult } from "./identity-pack-consume";
import { resolveImageLoraForRender } from "./image-loras";
import { loadReferenceOverrides } from "./image-workflow-defaults";
import { resolveImageProfileForTask } from "./model-profiles";
import { loadImageModels } from "./models";
import {
  buildReferenceViews,
  REFERENCE_VIEW_BODY_REFERENCE_DROPPED,
  REFERENCE_VIEW_UPSTREAM_UNAPPROVED,
  referenceViewBodyRoutes,
  runReferenceViewBuilds,
} from "./reference-view-build";
import { loadConsumableReferenceView, REFERENCE_VIEW_DROPPED_FOR_CAPACITY } from "./reference-view-consume";
import {
  failReferenceView,
  finalizeReferenceView,
  readAcceptedPortraitSource,
  reserveReferenceViewForBuild,
} from "./reference-view-store";
import { runPortraitEdit } from "./portrait-image-system";

/**
 * **One admitted batch renders all at once.**
 *
 * The build used to walk its target list with two workers on a shared cursor,
 * so an eight-view sheet reached the provider in four waves and the owner
 * watched a grid fill two tiles at a time. Nothing about spend was being
 * protected — the daily image budget, backpressure and the per-user job cap all
 * decide that upstream, and the batch is admitted and charged once before this
 * function is reached — so the only thing the throttle bought was latency.
 *
 * Three claims, all invisible in a passing render and cheap to lose again:
 *
 * 1. **Every target starts before any target settles.** The deferred builds
 *    below never resolve until the assertion has run, so a worker pool of any
 *    fixed width fails: it can only have its own width in flight. This is the
 *    concurrency proof the outcome asks for, stated against the fan-out rather
 *    than against a database.
 * 2. **Settlement stays per-slot.** A refusal — a moderated `bare` view is the
 *    expected instance — is one `false` among the results. It may not cancel,
 *    delay or miscount the targets beside it, because each one has already
 *    settled its own row.
 * 3. **A thrown defect fails only after sibling settlement.** Fulfilled workers
 *    must finish their finalization and lease release before the batch reports
 *    the rejection to its shared job.
 *
 * The build of a single view is not re-proven here; `buildOneReferenceView`
 * owns expected failures. The rejection case pins the batch cleanup boundary
 * when a defect breaches that never-throwing contract.
 */

/** A build that hangs until the test releases it, so "started" and "settled" are distinguishable. */
function deferred(): { promise: Promise<boolean>; resolve: (ok: boolean) => void; reject: (reason: unknown) => void } {
  let resolve: (ok: boolean) => void = () => undefined;
  let reject: (reason: unknown) => void = () => undefined;
  const promise = new Promise<boolean>((settle, fail) => {
    resolve = settle;
    reject = fail;
  });
  return { promise, resolve, reject };
}

describe("runReferenceViewBuilds", () => {
  it("starts every target before any of them settles, and counts what each one returned", async () => {
    const targets = allReferenceViews();
    const started: string[] = [];
    const pending: Array<ReturnType<typeof deferred>> = [];

    const run = runReferenceViewBuilds(targets, (target) => {
      started.push(`${target.angle}:${target.wardrobe}`);
      const gate = deferred();
      pending.push(gate);
      return gate.promise;
    });

    // Nothing has been allowed to finish yet: a two-worker cursor would show 2.
    expect(started).toHaveLength(targets.length);
    expect(new Set(started).size).toBe(targets.length);

    // The refusal lands first and alone. The rest are still in flight, which is
    // the failure mode worth pinning: one moderated view may not take the sheet.
    pending[0]?.resolve(false);
    for (const gate of pending.slice(1)) gate.resolve(true);

    await expect(run).resolves.toEqual({ built: targets.length - 1, failed: 1 });
  });

  it("waits for every worker to settle before propagating a rejection", async () => {
    const targets = allReferenceViews().slice(0, 2);
    const rejected = deferred();
    const sibling = deferred();
    const finalized: string[] = [];
    let call = 0;
    const failure = new Error("worker defect");

    const run = runReferenceViewBuilds(targets, () => {
      if (call++ === 0) return rejected.promise;
      return sibling.promise.then((ok) => {
        finalized.push("sibling");
        return ok;
      });
    });
    let propagated: unknown;
    const observed = run.then(
      () => "resolved" as const,
      (error: unknown) => { propagated = error; return "rejected" as const; },
    );
    const rejectionObserved = rejected.promise.catch(() => undefined);

    rejected.reject(failure);
    // Wait through the rejected worker and the batch's own reaction turn. A
    // fail-fast Promise.all has propagated by now; this batch must stay pending
    // because its sibling has not finalized yet.
    await rejectionObserved;
    await Promise.resolve();
    expect(propagated).toBeUndefined();
    expect(finalized).toEqual([]);

    sibling.resolve(true);
    await expect(observed).resolves.toBe("rejected");
    expect(finalized).toEqual(["sibling"]);
    expect(propagated).toBe(failure);
  });
});

// ---------------------------------------------------------------------------
// One bare view's intimate route, and the age gate in front of it
// ---------------------------------------------------------------------------

const mockProgram = vi.mocked(buildCharacterPromptProgram);
const mockIntent = vi.mocked(runPortraitEdit);
const mockPipeline = vi.mocked(runImagePipeline);
const mockReserve = vi.mocked(reserveReferenceViewForBuild);
const mockResolveProfile = vi.mocked(resolveImageProfileForTask);
const mockModels = vi.mocked(loadImageModels);
const mockResolveLora = vi.mocked(resolveImageLoraForRender);

const pipelineCalls: ImagePipelineOptions[] = [];

const FRONT_BARE: ReferenceView = { angle: "front_full", wardrobe: "bare" };

/** The deployment's `variant` default on Civitai Qwen Image 2.1 — the owner's 2026-10-01 default. */
const QWEN21_VARIANT: ResolvedImageProfile = {
  model: imageModelSchema.parse({
    id: "imgmdlcivqwen21aaaaaaaa",
    slug: CIVITAI_QWEN_IMAGE_21_SLUG,
    label: "Qwen Image 2.1 (Civitai)",
    canGenerate: true,
    canEdit: true,
    editKind: "multi_reference_compose",
    identityPreservation: "strong",
    referenceField: "images",
    referenceArity: "array",
    maxReferences: 10,
    probedVersionId: "3352534",
  }),
  profile: imageModelProfileSchema.parse({
    id: "imgprfqwen21variantaaaa",
    imageModelId: "imgmdlcivqwen21aaaaaaaa",
    key: "variant-standard",
    label: "Variant Standard",
    task: "variant",
    operation: "edit",
    promptStrategy: "instruction_edit",
  }),
};

/** Seedream is the deployed `variant` default and renders bare views natively. */
const SEEDREAM45_VARIANT = resolvedImageProfileFixture({
  slug: "bytedance/seedream-4.5",
  task: "variant",
  key: "variant-standard",
});

/** A `variant` default on 2511 itself — a model the intimate-route policy does not list. */
const QWEN2511_VARIANT = resolvedImageProfileFixture({
  slug: INTIMATE_SCENE_LORA_MODEL_SLUG,
  task: "variant",
  key: "variant-standard",
});

/** The intimate model's REGISTERED row, carrying the two probed LoRA controls. */
function intimateModel(): ImageModel {
  return imageModelSchema.parse({
    id: "imgmdlqwen2511aaaaaaaaaa",
    slug: INTIMATE_SCENE_LORA_MODEL_SLUG,
    label: "Qwen Image Edit 2511",
    canGenerate: false,
    canEdit: true,
    editKind: "instruction_edit",
    identityPreservation: "strong",
    referenceField: "image",
    referenceArity: "array",
    maxReferences: 3,
    probedVersionId: "a0670a7f47d5975347c105b6ce71456c4377d511993975988127dee03ca6c729",
    advancedCapabilities: {
      controls: {
        loraWeights: { field: "lora_weights", type: "string" },
        loraScale: { field: "lora_scale", type: "number", minimum: 0, maximum: 4 },
      },
    },
  });
}

const BINDING_2511: ImageLoraRenderBinding = {
  id: INTIMATE_SCENE_LORA_ID,
  label: "Qwen Image Edit 2511 NSFW all inclusive v2.0",
  locator: "https://civitai.com/api/download/models/3160956?type=Model&format=SafeTensor",
  scale: 1,
  promptPrefix: null,
  promptSuffix: null,
  triggerWords: [],
};

/** The probe sheet with its apparent-age band replaced, or removed when `band` is null. */
function profileWithAge(band: string | null) {
  const base = laneProbeProfile();
  return {
    ...base,
    attributes:
      band === null
        ? base.attributes.filter((entry) => entry.id !== "identity.apparent_age")
        : base.attributes.map((entry) => (entry.id === "identity.apparent_age" ? { ...entry, value: band } : entry)),
  };
}

/** The character row the build reads, owned and with an accepted portrait. */
function stubCharacter(profile: ReturnType<typeof profileWithAge>): void {
  const row = {
    id: "chr-nyx",
    ownerId: "usr-1",
    name: "Nyx",
    profile,
    acceptedAvatarImageId: "img-accepted",
    updatedAt: new Date("2026-10-01T00:00:00.000Z"),
  };
  vi.mocked(db).mockImplementation(() => {
    const chain = {
      select: () => chain,
      from: () => chain,
      where: () => chain,
      limit: () => Promise.resolve([row]),
    };
    return chain as unknown as ReturnType<typeof db>;
  });
}

function packOk(): Extract<IdentityPackRenderReferencesResult, { ok: true }> {
  return {
    ok: true,
    references: [
      {
        reference: {
          role: "identity",
          required: true,
          priority: 1,
          sourceImageId: "img-accepted",
          buffer: Buffer.from("pack-bytes"),
        },
        provenance: record("canonical_identity", "img-accepted"),
        candidate: candidate("canonical_identity", true, "img-accepted"),
        source: "uploaded",
        appearanceRevision: null,
      },
    ],
    provenance: [record("canonical_identity", "img-accepted")],
  };
}

/**
 * A compiled program stand-in. The compiler is not under test here — which
 * profile it is asked to compile for, and with what reveal and references, is.
 * It sends every reference it was handed, as a model with room for all of them
 * would; the capacity case overrides that.
 */
function compiledFrom(input: Parameters<typeof buildCharacterPromptProgram>[0]): CharacterPromptProgram {
  return {
    kind: "compiled",
    prompt: "the compiled view prompt",
    negativePrompt: null,
    meta: {},
    sentReferences: input.references.map((entry) => entry.reference),
    droppedReferences: [],
  } as unknown as CharacterPromptProgram;
}

/** The approved upstream view the consumable seam hands over, named after its slot. */
function upstreamFor(view: ReferenceView) {
  return {
    ok: true as const,
    attemptId: `rv-${view.angle}-${view.wardrobe}`,
    // A restored copy's lineage differs from its attempt id; the row records the lineage.
    lineageId: `lineage-${view.angle}-${view.wardrobe}`,
    imageId: `img-rv-${view.angle}-${view.wardrobe}`,
    buffer: Buffer.from("upstream-bytes"),
    sourceImageId: "img-accepted",
    faceVisibility: "full" as const,
    appearanceRevision: "v1:upstream",
  };
}

function build(targets?: readonly ReferenceView[]) {
  return buildReferenceViews({
    jobId: "job-1",
    characterId: "chr-nyx",
    ownerId: "usr-1",
    ...(targets === undefined ? {} : { targets }),
  });
}

/** The meta the one reserved view row was written with. */
function reservedMeta(): Record<string, unknown> {
  const meta = pipelineCalls[0]?.asset.meta;
  if (meta === undefined) throw new Error("no view row was reserved");
  return meta;
}

let savedToken: string | undefined;

beforeEach(() => {
  // Cleared, not reset: the `../ai` stubs keep their deployment answers.
  vi.clearAllMocks();
  pipelineCalls.length = 0;
  vi.mocked(loadReferenceOverrides).mockResolvedValue(new Map([["reference", null]]));
  savedToken = process.env.CIVITAI_API_TOKEN;
  process.env.CIVITAI_API_TOKEN = "civitai-test-token-value";
  stubCharacter(profileWithAge("late_twenties"));
  vi.mocked(readAcceptedPortraitSource).mockResolvedValue({ ok: true, imageId: "img-accepted", contentHash: "hash-1" });
  vi.mocked(loadDefaultWardrobeWithRevisions).mockResolvedValue({ wardrobe: [], revisions: [] });
  // No body images unless a case gives the character some.
  vi.mocked(loadBodyReferencesForBuild).mockResolvedValue({ sendable: [], loaded: [] });
  mockReserve.mockImplementation(async (input) => ({
    viewId: `view-${input.view.angle}-${input.view.wardrobe}`, secondaryBodyViewApproved: input.secondaryBodyView !== undefined,
  }));
  vi.mocked(finalizeReferenceView).mockResolvedValue("ready");
  vi.mocked(failReferenceView).mockResolvedValue("failed");
  mockResolveProfile.mockResolvedValue(QWEN21_VARIANT);
  vi.mocked(identityPackRenderReferences).mockResolvedValue(packOk());
  mockProgram.mockImplementation(compiledFrom);
  vi.mocked(loadConsumableReferenceView).mockImplementation(async (input) => upstreamFor(input.view));
  mockIntent.mockResolvedValue({ ok: true, image: Buffer.from("rendered") });
  // The shell's own order: a precondition fails the row before `produce` runs.
  mockPipeline.mockImplementation(async (opts) => {
    pipelineCalls.push(opts);
    if ((opts.failedPrecondition ?? null) !== null) return { imageId: "img-view", status: "failed" };
    const produced = await opts.produce({ id: "img-view" } as unknown as ImageRow);
    return { imageId: "img-view", status: produced.ok ? "ready" : "failed" };
  });
  mockModels.mockResolvedValue([intimateModel()]);
  mockResolveLora.mockResolvedValue({ ok: true, binding: BINDING_2511 });
});

afterEach(() => {
  if (savedToken === undefined) delete process.env.CIVITAI_API_TOKEN;
  else process.env.CIVITAI_API_TOKEN = savedToken;
});

describe("configured reference-view defaults", () => {
  it.each([10, 1])("plans and words uploaded body images with Wiro capacity %i", async (maxReferences) => {
    const seed = resolvedImageProfileFixture({
      slug: REFERENCE_MODEL_SLUG,
      task: "variant",
      key: "variant-standard",
      referencePolicy: { allowedRoles: ["identity"], requiredRoles: ["identity"], roleOrder: ["identity"] },
    });
    const profile = {
      model: { ...seed.model, referenceField: "inputImage", maxReferences },
      profile: { ...seed.profile, id: INITIAL_REFERENCE_PROFILE },
    };
    const actual = await vi.importActual<typeof import("./character-prompt-program")>("./character-prompt-program");
    const programs: CharacterPromptProgram[] = [];
    mockProgram.mockImplementation((input) => {
      const result = actual.buildCharacterPromptProgram(input);
      if (isCharacterPromptCompiled(result)) programs.push(result);
      return result;
    });
    vi.mocked(loadReferenceOverrides).mockResolvedValue(new Map());
    mockResolveProfile.mockResolvedValue(profile);
    const bodyImage: LoadedBodyReference = {
      slot: 1, imageId: "synthetic-body-upload", tag: "unclothed", buffer: Buffer.from("synthetic-body"),
    };
    const clothedImage: LoadedBodyReference = {
      slot: 2, imageId: "synthetic-clothed-body-upload", tag: "clothed", buffer: Buffer.from("synthetic-clothed-body"),
    };
    const uploads = [bodyImage, clothedImage];
    vi.mocked(loadBodyReferencesForBuild).mockResolvedValue({ sendable: uploads, loaded: uploads });
    vi.mocked(loadDefaultWardrobeWithRevisions).mockResolvedValue({
      wardrobe: [{ name: "linen travel coat", coverage: ["chest", "groin"], layer: 1 }],
      revisions: [],
    });
    const dressed: ReferenceView = { angle: "front_full", wardrobe: "clothed" };
    const supportsBody = maxReferences > 1;
    expect(await referenceViewBodyRoutes()).toEqual({ clothed: supportsBody, bare: supportsBody });
    const report = await build([dressed, FRONT_BARE]);

    expect(report).toMatchObject({ built: 2, failed: 0 });
    expect(mockResolveProfile).toHaveBeenCalledWith("variant", INITIAL_REFERENCE_PROFILE, expect.anything());
    expect(mockIntent.mock.calls.map(([intent]) => intent.profile.profile.referencePolicy)).toEqual(
      Array.from({ length: 2 }, () => expect.objectContaining({ allowedRoles: ["identity", "body"], roleOrder: ["identity", "body"] })),
    );
    expect(mockResolveLora).not.toHaveBeenCalled();
    const [clothed, bare] = programs;
    if (!clothed || !bare) throw new Error("expected two compiled source-seeded Wiro views");
    expect(clothed.prompt).toContain("linen travel coat");
    expect(clothed.prompt).not.toMatch(/puffy|nipples/i);
    expect(bare.prompt).not.toContain("linen travel coat");
    expect(bare.prompt).not.toContain("Render each person exactly once, matched to their own reference image");
    const portrait = ["identity", "img-accepted", true];
    const body = ["body", bodyImage.imageId, false];
    const upstream = ["identity", upstreamFor(dressed).imageId, false];
    const references = (program: CharacterPromptProgram) =>
      program.sentReferences.map((ref) => [ref.role, ref.sourceImageId, ref.required]);
    expect(references(clothed)).toEqual(supportsBody ? [portrait, ["body", clothedImage.imageId, false], body] : [portrait]);
    expect(references(bare)).toEqual(supportsBody ? [portrait, upstream, body] : [portrait]);
    expect(mockIntent.mock.calls.map(([intent]) => intent.references))
      .toEqual([clothed.sentReferences, bare.sentReferences]);
    for (const program of [clothed, bare]) {
      expect(program.binding.promptDialectId).toBe("seedream_5_lite_prose");
      if (supportsBody) {
        const ordinal = program === clothed ? 2 : 3;
        expect(program.prompt).toContain(`Image ${ordinal} is a body reference`);
        expect(program.prompt).toContain("Image 3 is a body reference");
        expect(program.prompt).toContain("Follow the identity references for the face and the prompt for wardrobe");
      } else {
        expect(program.prompt).not.toContain("is a body reference");
        expect(program.droppedReferences).toEqual(expect.arrayContaining([
          { reference: expect.objectContaining({ role: "body", sourceImageId: bodyImage.imageId }), reason: "model_capacity" },
        ]));
      }
    }
    if (supportsBody) expect(bare.prompt).toContain("additional reference views show this same person");
  });

  it("does not render or substitute when the selected profile is missing", async () => {
    vi.mocked(loadReferenceOverrides).mockResolvedValue(new Map());
    mockResolveProfile.mockResolvedValue(null);
    expect(await build([FRONT_BARE])).toMatchObject({ built: 0, failed: 1 });
    expect(pipelineCalls[0]?.failedPrecondition).toContain("Settings");
    expect(mockIntent).not.toHaveBeenCalled();
  });
});

describe("a bare view's intimate route (#663)", () => {
  it.each([
    ["Civitai Qwen Image 2.1", QWEN21_VARIANT],
    ["Seedream 4.5", SEEDREAM45_VARIANT],
  ])("renders on the resolved %s variant profile, with no LoRA and no 2511", async (_label, profile) => {
    mockResolveProfile.mockResolvedValue(profile);

    const report = await build([FRONT_BARE]);

    expect(report).toMatchObject({ status: "built", built: 1, failed: 0 });
    const intent = mockIntent.mock.calls[0]?.[0];
    expect(intent?.profile).toBe(profile);
    expect(intent && "resolvedLora" in intent).toBe(false);
    // Compiled for the model it renders on, with the anatomy the bare view states.
    expect(mockProgram.mock.calls[0]?.[0]).toMatchObject({ profile, intimateReveal: true });
    expect(mockModels).not.toHaveBeenCalled();
    expect(mockResolveLora).not.toHaveBeenCalled();

    const meta = reservedMeta();
    expect(meta.model).toBe(qualifiedImageModelIdentity(profile.model));
    expect("lora" in meta).toBe(false);
    expect(meta.intimateRoute).toEqual({ lora: null, reason: "no_anatomy_lora_curated" });
  });

  it("keeps the anatomy LoRA on the intimate model when the variant default is a model the policy does not list", async () => {
    mockResolveProfile.mockResolvedValue(QWEN2511_VARIANT);

    await build([FRONT_BARE]);

    const intent = mockIntent.mock.calls[0]?.[0];
    expect(intent?.profile.model.id).toBe("imgmdlqwen2511aaaaaaaaaa");
    expect(intent?.profile.profile).toBe(QWEN2511_VARIANT.profile);
    expect(intent?.resolvedLora).toEqual(BINDING_2511);
    const meta = reservedMeta();
    expect(meta.lora).toBe(INTIMATE_SCENE_LORA_ID);
    expect(meta.intimateRoute).toEqual({ lora: INTIMATE_SCENE_LORA_ID, reason: "anatomy_lora" });
  });

  it("still fails that one view, before spend, when the intimate-model pairing misses a leg", async () => {
    mockResolveProfile.mockResolvedValue(QWEN2511_VARIANT);
    mockModels.mockResolvedValue([]);

    const report = await build([FRONT_BARE]);

    expect(report).toMatchObject({ built: 0, failed: 1 });
    expect(pipelineCalls[0]?.failedPrecondition).toMatch(/^the anatomy LoRA is unavailable \(model\)/);
    expect(mockIntent).not.toHaveBeenCalled();
    expect(vi.mocked(failReferenceView).mock.calls[0]?.[0].failureMessage).toMatch(/\(model\)/);
  });
});

/**
 * THE AGE GATE IS UNCHANGED BY THE ROUTE (#663). The plan drops every bare slot
 * for a character whose apparent age is a minor band or does not resolve, before
 * anything is reserved — so on a deployment whose `variant` default is Qwen
 * Image 2.1 no bare row is ever reserved, no intimate route is ever resolved,
 * and nothing reaches a model, whichever slots the caller asks for.
 */
describe("the age gate in front of the intimate route", () => {
  it.each([
    ["a minor apparent-age band", "teen"],
    ["no resolvable apparent age", null],
  ])("builds no bare view for %s, even when one is asked for by name", async (_label, band) => {
    stubCharacter(profileWithAge(band));

    const report = await build([FRONT_BARE]);

    // The plan is the clothed half of the sheet, one view per angle.
    expect(report).toEqual({ status: "built", planned: referenceViewAngles.length, built: 0, failed: 0 });
    expect(mockReserve).not.toHaveBeenCalled();
    expect(mockResolveProfile).not.toHaveBeenCalled();
    expect(mockModels).not.toHaveBeenCalled();
    expect(mockResolveLora).not.toHaveBeenCalled();
    expect(mockIntent).not.toHaveBeenCalled();
  });

  it.each([
    ["a minor apparent-age band", "teen"],
    ["no resolvable apparent age", null],
  ])("builds only clothed views, with no intimate reveal, for %s's whole sheet", async (_label, band) => {
    stubCharacter(profileWithAge(band));

    await build();

    expect(mockReserve.mock.calls.length).toBeGreaterThan(0);
    expect(mockReserve.mock.calls.every(([input]) => input.view.wardrobe === "clothed")).toBe(true);
    expect(mockProgram.mock.calls.every(([input]) => input.intimateReveal !== true)).toBe(true);
    expect(mockModels).not.toHaveBeenCalled();
    expect(mockResolveLora).not.toHaveBeenCalled();
    expect(pipelineCalls.every((call) => !("intimateRoute" in (call.asset.meta ?? {})))).toBe(true);
  });
});

/**
 * NO NON-ADULT IS DRAWN UNDRESSED, NOT EVEN ON A `clothed` VIEW (owner ruling
 * 2026-10-01). A character with no saved outfit reads bare on the clothed axis
 * too, and exposure facts are stated on every route — so a minor's `clothed`
 * view would describe them bare on any model. The prompt seam refuses it; this
 * runs the REAL compiler (the suite stubs it elsewhere) to pin that the view's
 * row fails before spend with the seam's words, which name the fix.
 */
describe("a minor's clothed view with no saved outfit", () => {
  const FRONT_CLOTHED: ReferenceView = { angle: "front_full", wardrobe: "clothed" };

  it("fails that view before spend, saying a saved outfit is needed", async () => {
    const actual = await vi.importActual<typeof import("./character-prompt-program")>("./character-prompt-program");
    mockProgram.mockImplementation(actual.buildCharacterPromptProgram);
    stubCharacter(profileWithAge("teen"));
    const sink = new DiagnosticCollector();

    const report = await buildReferenceViews({
      jobId: "job-1",
      characterId: "chr-nyx",
      ownerId: "usr-1",
      targets: [FRONT_CLOTHED],
      sink,
    });

    expect(report).toMatchObject({ built: 0, failed: 1 });
    expect(mockIntent).not.toHaveBeenCalled();
    const failure = vi.mocked(failReferenceView).mock.calls[0]?.[0].failureMessage;
    expect(failure).toContain("does not resolve to an adult");
    expect(failure).toContain("saved outfit");
    expect(sink.items.some((item) => item.code === IMAGE_CHARACTER_PROMPT_NON_ADULT_EXPOSED)).toBe(true);
  });
});

/**
 * A portrait can establish a face and the upper half of a corset while cropping
 * out the lower outfit. The full-length clothed view must therefore take its
 * garment truth from the saved wardrobe, through the same projection that
 * owns an ordinary standalone cut, rather than asking the edit model to keep
 * invisible clothing from its portrait source.
 */
describe("a full-length clothed view's saved outfit (#713)", () => {
  const FRONT_CLOTHED: ReferenceView = { angle: "front_full", wardrobe: "clothed" };
  // The standalone read token schema validates every wardrobe source revision.
  // This mirrors the loader's `{ owner, entityId, revision }` record instead of
  // handing the real compiler the old string-only test shorthand.
  const OUTFIT_REVISION = { owner: "item.library", entityId: "item-outfit", revision: "2026-10-05T00:00:00.000Z" };

  it("sends distinct saved corset and skirt detail as the wardrobe edit, without source-preserving either garment", async () => {
    const actual = await vi.importActual<typeof import("./character-prompt-program")>("./character-prompt-program");
    mockProgram.mockImplementation(actual.buildCharacterPromptProgram);
    vi.mocked(loadDefaultWardrobeWithRevisions).mockResolvedValue({
      wardrobe: [
        {
          name: "corset",
          description: "a black lace corset",
          appearance: "boned with satin trim",
          coverage: ["chest", "waist"],
          layer: 1,
        },
        {
          name: "skirt",
          description: "a separate black frilly skirt",
          appearance: "layered ruffles",
          coverage: ["pelvis", "thighs"],
          layer: 1,
        },
      ],
      revisions: [OUTFIT_REVISION],
    });

    const report = await build([FRONT_CLOTHED]);
    const request = mockIntent.mock.calls[0]?.[0];

    expect(report).toMatchObject({ built: 1, failed: 0 });
    expect(request?.prompt).toContain("black lace corset");
    expect(request?.prompt).toContain("boned with satin trim");
    expect(request?.prompt).toContain("separate black frilly skirt");
    expect(request?.prompt).toContain("layered ruffles");
    expect(request?.prompt).toContain("from the top of Nyx's head down to the floor Nyx stands on");

    // The operation's typed change concept, rather than one incidental dialect
    // spelling, is what removes ALL existing clothing facts from the preserve
    // set. A pose edit would keep `source/wardrobe` and ask the model to retain
    // an outfit that this full-frame request replaces from saved state.
    const operation = mockProgram.mock.calls[0]?.[0].operation;
    if (operation === undefined) throw new Error("the reference-view prompt did not receive an operation");
    const changed = operation([
      {
        kind: "subject",
        ref: "subject.nyx",
        entityId: "nyx",
        label: "Nyx",
        facts: [
          {
            key: "source/identity",
            concept: "subject.identity",
            value: "Nyx",
            semanticTags: [],
            disposition: "required_visual",
            priority: 1,
            source: { owner: "test", key: "identity" },
          },
          {
            key: "source/wardrobe",
            concept: "subject.wardrobe",
            value: "a portrait-only outfit",
            semanticTags: [],
            disposition: "required_visual",
            priority: 1,
            source: { owner: "test", key: "wardrobe" },
          },
        ],
        morphology: [],
        missingRequired: [],
      },
    ]).change;
    expect(changed?.concept).toBe("subject.wardrobe");
    expect(changed?.preserve).toEqual(["source/identity"]);
  });

  it("keeps the saved wardrobe out of a bare view", async () => {
    const actual = await vi.importActual<typeof import("./character-prompt-program")>("./character-prompt-program");
    mockProgram.mockImplementation(actual.buildCharacterPromptProgram);
    vi.mocked(loadDefaultWardrobeWithRevisions).mockResolvedValue({
      wardrobe: [
        { name: "corset", description: "a black lace corset", coverage: ["chest", "waist"], layer: 1 },
        { name: "skirt", description: "a separate black frilly skirt", coverage: ["pelvis", "thighs"], layer: 1 },
      ],
      revisions: [OUTFIT_REVISION],
    });

    const report = await build([FRONT_BARE]);
    const request = mockIntent.mock.calls[0]?.[0];

    expect(report).toMatchObject({ built: 1, failed: 0 });
    expect(request?.prompt).not.toContain("black lace corset");
    expect(request?.prompt).not.toContain("separate black frilly skirt");
  });

  it.each([
    ["the saved outfit cannot be loaded", { wardrobe: [], revisions: [], failed: true }],
    [
      "a saved garment's coverage is unreadable",
      {
        wardrobe: [{ name: "corset", description: "a black lace corset", coverage: [], layer: 1 }],
        revisions: [OUTFIT_REVISION],
        coverageUnreliableIds: ["corset"],
      },
    ],
  ])("keeps a clothed view conservatively covered when %s", async (_label, load) => {
    const actual = await vi.importActual<typeof import("./character-prompt-program")>("./character-prompt-program");
    mockProgram.mockImplementation(actual.buildCharacterPromptProgram);
    vi.mocked(loadDefaultWardrobeWithRevisions).mockResolvedValue(load);

    const report = await build([FRONT_CLOTHED]);
    const request = mockIntent.mock.calls[0]?.[0];

    expect(report).toMatchObject({ built: 1, failed: 0 });
    expect(request?.prompt).not.toMatch(/\b(?:bare|topless|nude)\b/i);
    expect(request?.prompt).not.toContain("black lace corset");
  });
});

/**
 * **A view renders from the approved view it is built from** (#670).
 *
 * The sheet shares one body because each dependent view renders with its
 * upstream view beside the identity pack. Four claims, each silent in a
 * passing render:
 *
 * 1. The upstream rides as an OPTIONAL identity reference AFTER the pack's
 *    required anchors, introduced in the registry's own words and stamped with
 *    the upstream asset's appearance revision. A lane that put it first, or
 *    sent it required, would let a view stand in for the portrait's face.
 * 2. The row records the upstream attempt it was rendered from, which is what
 *    lets the view go stale when that attempt is replaced.
 * 3. An upstream that is not approved reserves and renders NOTHING: a view of
 *    an unapproved body is the exact failure the order exists to stop.
 * 4. A model with no room for the upstream records no upstream, because the
 *    view never depended on it.
 */
describe("optional opposite-side body reference", () => {
  const right: ReferenceView = { angle: "side_right", wardrobe: "bare" };
  const clothedRight: ReferenceView = { angle: "side_right", wardrobe: "clothed" };
  const bareLeft: ReferenceView = { angle: "side_left", wardrobe: "bare" };

  async function useRealPrompt(profile = QWEN21_VARIANT) {
    const actual = await vi.importActual<typeof import("./character-prompt-program")>("./character-prompt-program");
    mockProgram.mockImplementation(actual.buildCharacterPromptProgram);
    mockResolveProfile.mockResolvedValue(profile);
  }

  it("uses clothed right for the shot and approved left only for proportions, with exact provenance", async () => {
    vi.mocked(loadReferenceOverrides).mockResolvedValue(new Map());
    const profile = {
      model: { ...QWEN21_VARIANT.model, slug: REFERENCE_MODEL_SLUG, maxReferences: 10 },
      profile: { ...QWEN21_VARIANT.profile, id: INITIAL_REFERENCE_PROFILE },
    };
    await useRealPrompt(profile);

    expect(await build([right])).toMatchObject({ built: 1, failed: 0 });
    expect(vi.mocked(loadConsumableReferenceView).mock.calls.map(([input]) => input.view)).toEqual([clothedRight, bareLeft]);
    const request = mockIntent.mock.calls[0]?.[0];
    expect(mockIntent).toHaveBeenCalledTimes(1);
    expect(request?.profile).toBe(profile);
    expect(request?.references.map((ref) => ref.sourceImageId))
      .toEqual(["img-accepted", upstreamFor(clothedRight).imageId, upstreamFor(bareLeft).imageId]);
    expect(request?.references[0]?.required).toBe(true);
    expect(request?.prompt).toContain("body proportions and silhouette only");
    expect(request?.prompt).toContain("dressed right-side reference for camera direction, pose, and framing");
    expect(request?.prompt).toContain("rather than flipping");
    expect(request?.prompt).toContain("original anatomical side");
    expect(reservedMeta().referenceView).toMatchObject({
      upstream: { angle: "side_right", wardrobe: "clothed", imageId: upstreamFor(clothedRight).imageId },
      secondaryBodyView: {
        angle: "side_left", wardrobe: "bare", imageId: upstreamFor(bareLeft).imageId,
        attemptId: upstreamFor(bareLeft).attemptId, lineageId: upstreamFor(bareLeft).lineageId,
      },
    });
    expect(vi.mocked(finalizeReferenceView).mock.calls[0]?.[0]).toMatchObject({
      upstreamViewId: upstreamFor(clothedRight).lineageId,
    });
  });

  it.each(["none_built", "stale", "unreviewed", "changed_under_lock", "model_capacity", "inline_byte_limit"] as const)(
    "keeps the same right-only plan without an extra render when %s",
    async (blocker) => {
      const profile = blocker === "inline_byte_limit" ? {
        ...SEEDREAM45_VARIANT,
        model: { ...SEEDREAM45_VARIANT.model, referenceTransport: "data_url" as const, maxReferences: 3 },
      } : {
        ...QWEN21_VARIANT,
        model: { ...QWEN21_VARIANT.model, maxReferences: blocker === "model_capacity" ? 2 : 10 },
      };
      await useRealPrompt(profile);
      vi.mocked(loadConsumableReferenceView).mockImplementation(async ({ view }) => {
        if (view.angle !== "side_left") return upstreamFor(view);
        switch (blocker) {
          case "none_built":
          case "stale":
          case "unreviewed":
            return { ok: false, reason: blocker };
          case "inline_byte_limit":
            return { ...upstreamFor(view), buffer: Buffer.alloc(7 * 1024 * 1024) };
          case "model_capacity":
          case "changed_under_lock":
            return upstreamFor(view);
        }
      });
      if (blocker === "changed_under_lock") {
        mockReserve.mockResolvedValueOnce({ viewId: "view-right-bare", secondaryBodyViewApproved: false });
      }

      expect(await build([right])).toMatchObject({ built: 1, failed: 0 });
      const request = mockIntent.mock.calls[0]?.[0];
      expect(mockIntent).toHaveBeenCalledTimes(1);
      expect(request?.profile).toBe(profile);
      expect(request?.references.map((ref) => ref.sourceImageId)).toEqual(["img-accepted", upstreamFor(clothedRight).imageId]);
      expect(request?.prompt).not.toContain("body proportions and silhouette only");
      expect(reservedMeta().referenceView).not.toHaveProperty("secondaryBodyView");
    },
  );

  it("does not load an extra view for any other slot", async () => {
    const otherViews = allReferenceViews().filter((view) => view.angle !== right.angle || view.wardrobe !== right.wardrobe);
    expect(await build(otherViews)).toMatchObject({ built: otherViews.length, failed: 0 });
    const expected = otherViews.flatMap((view) => referenceViewUpstream(view) ?? []);
    expect(vi.mocked(loadConsumableReferenceView).mock.calls.map(([input]) => input.view)).toEqual(expect.arrayContaining(expected));
    expect(loadConsumableReferenceView).toHaveBeenCalledTimes(expected.length);
    expect(mockReserve.mock.calls.every(([input]) => input.secondaryBodyView === undefined)).toBe(true);
    expect(mockIntent).toHaveBeenCalledTimes(otherViews.length);
  });
});

describe("a dependent view's upstream reference", () => {
  const ROOT_VIEW: ReferenceView = { angle: "front_full", wardrobe: "clothed" };
  const BACK_CLOTHED: ReferenceView = { angle: "back_full", wardrobe: "clothed" };
  const BACK_BARE: ReferenceView = { angle: "back_full", wardrobe: "bare" };

  it.each([
    ["another angle dressed, from the front dressed", BACK_CLOTHED],
    ["an undressed view, from its own angle dressed", BACK_BARE],
  ])("sends %s behind the pack, and records it", async (_label, view) => {
    const upstream = referenceViewUpstream(view);
    if (upstream === null) throw new Error("fixture view has no upstream");
    const loaded = upstreamFor(upstream);

    const report = await build([view]);

    expect(report).toMatchObject({ built: 1, failed: 0 });
    expect(vi.mocked(loadConsumableReferenceView).mock.calls[0]?.[0]).toMatchObject({ view: upstream });
    expect(mockReserve.mock.calls[0]?.[0]).toMatchObject({ view, upstreamViewId: loaded.lineageId });

    const references = mockProgram.mock.calls[0]?.[0].references ?? [];
    expect(references).toHaveLength(2);
    expect(references[0]?.reference).toMatchObject({ role: "identity", required: true, sourceImageId: "img-accepted" });
    expect(references[1]).toMatchObject({
      reference: { role: "identity", required: false, sourceImageId: loaded.imageId },
      subjectId: "chr-nyx",
      description: referenceViewUpstreamBinding(view),
      appearanceRevision: loaded.appearanceRevision,
    });
    // The renderer receives the same list in the same order the prompt numbered.
    expect(mockIntent.mock.calls[0]?.[0].references).toEqual(references.map((entry) => entry.reference));

    expect(vi.mocked(finalizeReferenceView).mock.calls[0]?.[0]).toMatchObject({ upstreamViewId: loaded.lineageId });
    expect(reservedMeta().referenceView).toMatchObject({
      upstream: {
        angle: upstream.angle, wardrobe: upstream.wardrobe, attemptId: loaded.attemptId, lineageId: loaded.lineageId, imageId: loaded.imageId,
      },
    });
  });

  it("sends no upstream for the root view, and records none", async () => {
    await build([ROOT_VIEW]);

    expect(loadConsumableReferenceView).not.toHaveBeenCalled();
    expect(mockReserve.mock.calls[0]?.[0]).toMatchObject({ upstreamViewId: null });
    expect(mockProgram.mock.calls[0]?.[0].references).toHaveLength(1);
    expect(vi.mocked(finalizeReferenceView).mock.calls[0]?.[0]).toMatchObject({ upstreamViewId: null });
    expect(reservedMeta().referenceView).not.toHaveProperty("upstream");
  });

  it("reserves and renders nothing when the view it is built from is not approved", async () => {
    vi.mocked(loadConsumableReferenceView).mockResolvedValue({ ok: false, reason: "unreviewed" });
    const sink = new DiagnosticCollector();

    const report = await buildReferenceViews({
      jobId: "job-1",
      characterId: "chr-nyx",
      ownerId: "usr-1",
      targets: [BACK_CLOTHED],
      sink,
    });

    expect(report).toMatchObject({ built: 0, failed: 1 });
    expect(mockReserve).not.toHaveBeenCalled();
    expect(mockPipeline).not.toHaveBeenCalled();
    expect(mockIntent).not.toHaveBeenCalled();
    expect(sink.items.some((item) => item.code === REFERENCE_VIEW_UPSTREAM_UNAPPROVED)).toBe(true);
  });

  it("records no upstream when the model had no room to send it", async () => {
    mockProgram.mockImplementation((input) => ({
      ...compiledFrom(input),
      // A one-slot model: the pack's required anchor took the only slot.
      sentReferences: input.references.slice(0, 1).map((entry) => entry.reference),
    }));
    const sink = new DiagnosticCollector();

    const report = await buildReferenceViews({
      jobId: "job-1",
      characterId: "chr-nyx",
      ownerId: "usr-1",
      targets: [BACK_CLOTHED],
      sink,
    });

    expect(report).toMatchObject({ built: 1, failed: 0 });
    expect(vi.mocked(finalizeReferenceView).mock.calls[0]?.[0]).toMatchObject({ upstreamViewId: null });
    expect(reservedMeta().referenceView).not.toHaveProperty("upstream");
    expect(sink.items.some((item) => item.code === REFERENCE_VIEW_DROPPED_FOR_CAPACITY)).toBe(true);
  });

  /*
   * A render can be billed and still fail its download (#682). The failed row
   * keeps its failed render's own images row and the upstream that render
   * actually sent — what a ready row would have recorded — because that is
   * what recovery installs the paid output against. The implementation this
   * kills nulls the link (the paid output becomes unrecoverable) or records the
   * reserved upstream rather than the sent one.
   */
  it("keeps the failed render's row and the upstream it sent when the render fails", async () => {
    mockIntent.mockResolvedValue({ ok: false, error: "Civitai output download failed (civitai_output_undelivered; retry=reconcile)" });
    const upstream = referenceViewUpstream(BACK_CLOTHED);
    if (upstream === null) throw new Error("fixture view has no upstream");

    const report = await build([BACK_CLOTHED]);

    expect(report).toMatchObject({ built: 0, failed: 1 });
    expect(vi.mocked(failReferenceView).mock.calls[0]?.[0]).toMatchObject({
      imageId: "img-view",
      upstreamViewId: upstreamFor(upstream).lineageId,
    });
    expect(finalizeReferenceView).not.toHaveBeenCalled();
  });

  it("records no upstream on a failed render the upstream never reached", async () => {
    mockIntent.mockResolvedValue({ ok: false, error: "the provider refused this render" });
    mockProgram.mockImplementation((input) => ({
      ...compiledFrom(input),
      sentReferences: input.references.slice(0, 1).map((entry) => entry.reference),
    }));

    await build([BACK_CLOTHED]);

    expect(vi.mocked(failReferenceView).mock.calls[0]?.[0]).toMatchObject({ imageId: "img-view", upstreamViewId: null });
  });
});

/**
 * **A view renders with the character's body images** (#671).
 *
 * Four claims, each silent in a passing render:
 *
 * 1. Routing: a dressed view sends every body image, dressed ones first; an
 *    undressed view sends the undressed ones only — after the pack's required
 *    anchors and the upstream view, as OPTIONAL `body` references of the
 *    character. A lane that sent one as an identity reference would let a body
 *    photograph's face into the identity lock.
 * 2. The reservation carries the set the worker read, so the store can refuse
 *    a render of a set the owner has since changed.
 * 3. Only the images the program actually sends are recorded, and the renderer
 *    receives exactly the program's send list.
 * 4. A body image the program could not send is said, with the program's own
 *    reason, and the view still renders.
 */
describe("the character's body images", () => {
  const ROOT_VIEW: ReferenceView = { angle: "front_full", wardrobe: "clothed" };
  const BACK_BARE: ReferenceView = { angle: "back_full", wardrobe: "bare" };
  const UNCLOTHED: LoadedBodyReference = { slot: 1, imageId: "img-body-1", tag: "unclothed", buffer: Buffer.from("body-1") };
  const CLOTHED: LoadedBodyReference = { slot: 2, imageId: "img-body-2", tag: "clothed", buffer: Buffer.from("body-2") };
  const SET_KEY = "img-body-1:unclothed,img-body-2:clothed";

  beforeEach(() => {
    vi.mocked(loadBodyReferencesForBuild).mockResolvedValue({ sendable: [UNCLOTHED, CLOTHED], loaded: [UNCLOTHED, CLOTHED] });
  });

  /** The body references one compile was handed, by image id, in send order. */
  const bodyImagesSent = (call = 0): (string | undefined)[] =>
    (mockProgram.mock.calls[call]?.[0].references ?? [])
      .filter((entry) => entry.reference.role === "body")
      .map((entry) => entry.reference.sourceImageId);

  it("sends every body image to a dressed view, dressed first, behind the pack, and records the set it read", async () => {
    const report = await build([ROOT_VIEW]);

    expect(report).toMatchObject({ built: 1, failed: 0 });
    const references = mockProgram.mock.calls[0]?.[0].references ?? [];
    expect(references.map((entry) => entry.reference.role)).toEqual(["identity", "body", "body"]);
    expect(bodyImagesSent()).toEqual([CLOTHED.imageId, UNCLOTHED.imageId]);
    for (const entry of references.slice(1)) {
      expect(entry).toMatchObject({ reference: { role: "body", required: false }, subjectId: "chr-nyx" });
      // Never a reference-authority input: a body image does not supersede the text.
      expect(entry.appearanceRevision).toBeUndefined();
      expect(entry.description).toBeUndefined();
    }
    expect(mockReserve.mock.calls[0]?.[0]).toMatchObject({ bodyReferenceSet: SET_KEY });
    expect(reservedMeta().referenceView).toMatchObject({
      bodyReferences: [
        { slot: CLOTHED.slot, imageId: CLOTHED.imageId, tag: "clothed" },
        { slot: UNCLOTHED.slot, imageId: UNCLOTHED.imageId, tag: "unclothed" },
      ],
    });
    expect(mockIntent.mock.calls[0]?.[0].references).toEqual(references.map((entry) => entry.reference));
  });

  it("sends only the undressed body images to an undressed view, after its own angle's dressed view", async () => {
    await build([BACK_BARE]);

    const references = mockProgram.mock.calls[0]?.[0].references ?? [];
    expect(references.map((entry) => [entry.reference.role, entry.reference.required])).toEqual([
      ["identity", true],
      ["identity", false],
      ["body", false],
    ]);
    expect(bodyImagesSent()).toEqual([UNCLOTHED.imageId]);
    // The set routed to THIS view — the unclothed image alone — is what the row records.
    expect(mockReserve.mock.calls[0]?.[0]).toMatchObject({ bodyReferenceSet: `${UNCLOTHED.imageId}:unclothed` });
  });

  it("records and renders only what the program sends, and says why the rest stayed behind", async () => {
    mockProgram.mockImplementation((input) => {
      const dropped = input.references.find((entry) => entry.reference.sourceImageId === UNCLOTHED.imageId);
      return {
        ...compiledFrom(input),
        sentReferences: input.references.filter((entry) => entry !== dropped).map((entry) => entry.reference),
        droppedReferences: dropped === undefined ? [] : [{ reference: dropped.reference, reason: "role_not_allowed" }],
      } as unknown as CharacterPromptProgram;
    });
    const sink = new DiagnosticCollector();

    const report = await buildReferenceViews({ jobId: "job-1", characterId: "chr-nyx", ownerId: "usr-1", targets: [ROOT_VIEW], sink });

    expect(report).toMatchObject({ built: 1, failed: 0 });
    expect(reservedMeta().referenceView).toMatchObject({
      bodyReferences: [{ slot: CLOTHED.slot, imageId: CLOTHED.imageId, tag: "clothed" }],
    });
    const sent = mockIntent.mock.calls[0]?.[0].references ?? [];
    expect(sent.map((reference) => reference.sourceImageId)).not.toContain(UNCLOTHED.imageId);
    const dropped = sink.items.filter((item) => item.code === REFERENCE_VIEW_BODY_REFERENCE_DROPPED);
    expect(dropped).toHaveLength(1);
    expect(dropped[0]?.severity).toBe("info");
    expect(dropped[0]?.context).toMatchObject({ imageId: UNCLOTHED.imageId, reason: "role_not_allowed" });
  });

  it("sends and records no body image for a character with none", async () => {
    vi.mocked(loadBodyReferencesForBuild).mockResolvedValue({ sendable: [], loaded: [] });

    await build([ROOT_VIEW]);

    expect(bodyImagesSent()).toEqual([]);
    expect(mockReserve.mock.calls[0]?.[0]).toMatchObject({ bodyReferenceSet: null });
    expect(reservedMeta().referenceView).not.toHaveProperty("bodyReferences");
  });
});

/**
 * **What the studio is told about the body images' route** (#671): whether a
 * build started now would send them to dressed and to undressed views, from the
 * profile and the bare route the build itself resolves, by the prompt seam's own
 * rule. The implementation this kills tells the owner their images are used on
 * a model that drops every one of them.
 */
describe("the body images' route, as a sheet read reports it", () => {
  it("sends to every view on the Qwen Image 2.1 default, whose dialect words the role", async () => {
    mockResolveProfile.mockResolvedValue(QWEN21_VARIANT);
    expect(await referenceViewBodyRoutes()).toEqual({ clothed: true, bare: true });
  });

  it("honors an explicit zero body cap", async () => {
    mockResolveProfile.mockResolvedValue({
      ...QWEN21_VARIANT,
      profile: { ...QWEN21_VARIANT.profile, referencePolicy: { ...QWEN21_VARIANT.profile.referencePolicy, maxPerRole: { body: 0 } } },
    });
    expect(await referenceViewBodyRoutes()).toEqual({ clothed: false, bare: false });
  });

  it("sends to no view when no variant profile resolves", async () => {
    mockResolveProfile.mockResolvedValue(null);
    expect(await referenceViewBodyRoutes()).toEqual({ clothed: false, bare: false });
  });
});
