import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SQL } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";
import {
  imageModelProfileSchema,
  imageModelSchema,
  imageReferencePolicySchema,
  type ResolvedImageProfile,
  type SceneVisualReference,
} from "@vesper/image-system";
import { parseImagePromptProgramProvenance, IMAGE_PROMPT_PROGRAM_META_KEY } from "@vesper/image-system/authoring";
import type { ResolvedImageAttempt } from "@vesper/image-system/server";
import { CIVITAI_QWEN_IMAGE_21_SLUG } from "@vesper/image-system/catalog";
import { createReplicateClient, DEFAULT_PREDICTION_TIMEOUT_MS } from "@vesper/image-system/server/replicate";
import { DiagnosticCollector } from "@/contracts/diagnostics";
import { appearanceRevisionOf } from "@/contracts/images/appearance-revision";
import {
  identityProvenanceFixture as record,
  LANE_PROBE_IMAGE_ID,
  LANE_PROBE_NAME,
  LANE_PROBE_SECOND_IMAGE_ID,
  LANE_PROBE_SECOND_NAME,
  LANE_PROBE_SECOND_SUBJECT_ID,
  LANE_PROBE_SUBJECT_ID,
  LANE_PROBE_THIRD_NAME,
  LANE_PROBE_THIRD_SUBJECT_ID,
  laneProbeCastSceneRender,
} from "@/server/test-support";

/**
 * `meta.identityReferences` honesty (identity packs 5B, codex review): the row
 * records provenance ONLY for identity references that actually reached the
 * provider. A refused render (failedPrecondition) records none — the row is
 * failed before anything is sent — and a capacity trim or a fallback rung drops
 * the entries whose bytes never travelled.
 *
 * Every case renders the probe's two-person scene over a REAL compiled program,
 * on an endpoint bound for the scene task: a rung that compiles no program is
 * dropped from the chain, so an unbound fixture would never reach the intent.
 * That also makes this the one end-to-end suite that reads a compiled scene
 * prompt beside the references its rung actually sent, which is where the
 * reference-payload invariant at the bottom lives.
 */

vi.mock("../ai", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../ai")>();
  return { ...actual, isDemoMode: vi.fn(), replicateClient: vi.fn() };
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

import { CIVITAI_QWEN_IMAGE_21_VERSION_ID, isDemoMode, recordPaidRenderOutput, replicateClient } from "../ai";
import { db } from "../db";
import { runImagePipeline, type ImagePipelineOptions, type ImageProduceResult } from "./assets";
import { RENDER_ATTEMPT_META_KEY, type ImageRow } from "./asset-storage";
import { renderWithModel } from "./models";
import { renderResolvedScene, type RenderResolvedSceneInput, type SceneRenderReferenceView } from "./scene";

const mockPipeline = vi.mocked(runImagePipeline);
const mockTransport = vi.mocked(renderWithModel);

const pipelineCalls: ImagePipelineOptions[] = [];
/** Each `db().select()...limit()` answers from here, in call order. */
const rowQueue: unknown[][] = [];
/** Every `db().update().set(payload)` lands here — the meta-correction writes. */
const updateCalls: Record<string, unknown>[] = [];
/** The WHERE condition of each of those writes, index-parallel with `updateCalls`. */
const whereCalls: unknown[] = [];

const MODEL_SLUG = "qwen/qwen-image-edit-2511";

/**
 * The bound scene endpoint — Qwen Edit 2511, a numbered-image dialect — as an
 * edit-capable model of the given reference capacity, so `multi_edit → edit` is
 * the real chain. The policy allows identity references and nothing else, which
 * is what lets planning drop a reference the lane offered.
 */
function sceneProfile(maxReferences: number): ResolvedImageProfile {
  return {
    model: imageModelSchema.parse({
      id: "mdl-2511",
      slug: MODEL_SLUG,
      label: "Qwen Image Edit 2511",
      canGenerate: false,
      canEdit: true,
      editKind: "instruction_edit",
      identityPreservation: "strong",
      referenceArity: "array",
      maxReferences,
    }),
    profile: imageModelProfileSchema.parse({
      id: "prf",
      imageModelId: "mdl-2511",
      key: "scene-standard",
      label: "scene",
      task: "scene",
      operation: "edit",
      promptStrategy: "instruction_edit",
      referencePolicy: imageReferencePolicySchema.parse({ requiredRoles: ["identity"] }),
    }),
  };
}

const profile = sceneProfile(2);
const civitaiProfile: ResolvedImageProfile = {
  model: {
    ...profile.model,
    slug: CIVITAI_QWEN_IMAGE_21_SLUG,
    probedVersionId: CIVITAI_QWEN_IMAGE_21_VERSION_ID,
    canGenerate: true,
  },
  profile: { ...profile.profile, referencePolicy: imageReferencePolicySchema.parse({}) },
};

/** A third person's anchor — nobody in the cast, so it only ever competes for a slot. */
const strangerRef = (imageId: string): SceneVisualReference => ({
  kind: "character",
  name: "Wren",
  role: "other",
  allowForIntimate: true,
  imageId,
  source: "generated",
});

/** The place's anchor, behind the people the way the queue orders it. */
const placeRef = (imageId: string): SceneVisualReference => ({
  kind: "location",
  name: "the study",
  role: "location",
  allowForIntimate: true,
  imageId,
  source: "generated",
});

const baseInput = (overrides: Partial<RenderResolvedSceneInput>): RenderResolvedSceneInput => ({
  ...laneProbeCastSceneRender(),
  mode: "multi",
  profile,
  linkage: { ownerId: "user1" },
  logResult: vi.fn(),
  ...overrides,
});

/** The probe scene plus one more reference and its bytes. */
function withExtraReference(extra: SceneVisualReference, bytes: string): Partial<RenderResolvedSceneInput> {
  const scene = laneProbeCastSceneRender();
  return {
    references: [...scene.references, extra],
    referenceBuffers: new Map([...scene.referenceBuffers, [extra.imageId ?? "", Buffer.from(bytes)]]),
  };
}

beforeEach(() => {
  vi.resetAllMocks();
  pipelineCalls.length = 0;
  rowQueue.length = 0;
  updateCalls.length = 0;
  whereCalls.length = 0;
  vi.mocked(isDemoMode).mockReturnValue(false);
  vi.mocked(db).mockImplementation(() => {
    const chain = {
      select: () => chain,
      from: () => chain,
      where: () => chain,
      limit: () => Promise.resolve(rowQueue.shift() ?? []),
      insert: () => chain,
      values: () => Promise.resolve([]),
      update: () => chain,
      set: (payload: Record<string, unknown>) => {
        updateCalls.push(payload);
        return {
          where: (condition: unknown) => {
            whereCalls.push(condition);
            // Awaitable as is (the corrections) and with `.returning()` (a
            // paid output's early record).
            return Object.assign(Promise.resolve([]), { returning: () => Promise.resolve([]) });
          },
        };
      },
    };
    return chain as unknown as ReturnType<typeof db>;
  });
  // The reserve → precondition → produce shell, minus the database. afterReserve
  // is deliberately not invoked — reference-row writes are not under test here.
  mockPipeline.mockImplementation(async (opts) => {
    pipelineCalls.push(opts);
    if ((opts.failedPrecondition ?? null) !== null) return { imageId: "img1", status: "failed" };
    const produced = await opts.produce({ id: "img1" } as unknown as ImageRow);
    return { imageId: "img1", status: produced.ok ? "ready" : "failed" };
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("renderResolvedScene identity provenance", () => {
  /**
   * The other half of the appearance-revision chain (issue #551): the caller
   * says what each stored reference depicts, and the scene render has to spend
   * that on the program it compiles — recovered from the `sourceImageId` the
   * reference already carries, since nothing else ties a planned slot back to
   * the row it came from.
   *
   * Asserted through the compiled program's own provenance rather than through
   * the prompt text, because the verdict is what this lane is responsible for
   * passing on; how a dialect words it is the dialect suite's claim.
   */
  it("spends the caller's reference appearance revisions on the compiled program", async () => {
    mockTransport.mockResolvedValue({ ok: true, image: Buffer.from("rendered") });
    const scene = laneProbeCastSceneRender();
    const focal = scene.cast.find((slice) => slice.subjectId === LANE_PROBE_SUBJECT_ID);
    if (focal === undefined) throw new Error("the probe cast lost its focal");

    await renderResolvedScene(
      baseInput({
        // The focal's anchor depicts exactly the cut this render draws; the
        // second cast member's anchor is unstamped, which is `unknown`.
        referenceAppearanceRevisions: new Map([[LANE_PROBE_IMAGE_ID, appearanceRevisionOf(focal.attributes)]]),
      }),
    );

    const provenance = parseImagePromptProgramProvenance(
      pipelineCalls[0]?.asset.meta?.[IMAGE_PROMPT_PROGRAM_META_KEY],
    );
    const verdicts = new Map(
      (provenance?.references ?? []).map((entry) => [entry.subjectRef, entry.preservation]),
    );
    expect(verdicts.get(`subject.${LANE_PROBE_SUBJECT_ID}`)).toBe("matches");
    expect(verdicts.get(`subject.${LANE_PROBE_SECOND_SUBJECT_ID}`)).toBe("unknown");
  });

  it("a refused render (failedPrecondition) records NO identityReferences — nothing was sent", async () => {
    await renderResolvedScene(
      baseInput({
        identityProvenance: [record("canonical_identity", LANE_PROBE_IMAGE_ID)],
        failedPrecondition: "identity references unavailable for Ilsa",
      }),
    );
    expect(mockTransport).not.toHaveBeenCalled();
    const meta = pipelineCalls[0]?.asset.meta;
    expect(meta && "identityReferences" in meta).toBe(false);
  });

  it("the primary attempt's send set is what persists — a capacity-trimmed anchor's provenance is dropped", async () => {
    mockTransport.mockResolvedValue({ ok: true, image: Buffer.from("rendered") });
    await renderResolvedScene(
      baseInput({
        // Three anchors on a two-reference model: imgC never travels.
        ...withExtraReference(strangerRef("imgC"), "c"),
        identityProvenance: [record("canonical_identity", LANE_PROBE_SECOND_IMAGE_ID), record("canonical_identity", "imgC")],
      }),
    );
    const meta = pipelineCalls[0]?.asset.meta;
    expect(meta?.identityReferences).toEqual([record("canonical_identity", LANE_PROBE_SECOND_IMAGE_ID)]);
    expect(updateCalls).toHaveLength(0); // primary rung won — the reserve-time record stands
  });

  it("a fallback to the single-reference rung rewrites the row to what that rung actually sent", async () => {
    // multi_edit fails outright (non-transient), the edit rung succeeds sending
    // only the primary anchor — whose provenance is not pack-sourced here.
    mockTransport
      .mockResolvedValueOnce({ ok: false, error: "multi boom" })
      .mockResolvedValueOnce({ ok: true, image: Buffer.from("rendered") });
    rowQueue.push([
      { meta: { model: `replicate/${MODEL_SLUG}`, identityReferences: [record("canonical_identity", LANE_PROBE_SECOND_IMAGE_ID)] } },
    ]);

    await renderResolvedScene(
      baseInput({ identityProvenance: [record("canonical_identity", LANE_PROBE_SECOND_IMAGE_ID)] }),
    );
    // Reserved against the multi_edit plan: the second anchor was going to travel.
    expect(pipelineCalls[0]?.asset.meta?.identityReferences).toEqual([record("canonical_identity", LANE_PROBE_SECOND_IMAGE_ID)]);
    // The surviving edit rung sent the primary anchor alone, so the correction removes the claim.
    const corrected = updateCalls[0];
    expect(corrected).toBeDefined();
    const correctedMeta = corrected?.meta as Record<string, unknown>;
    expect("identityReferences" in correctedMeta).toBe(false);
    expect(mockTransport.mock.calls.map(([request]) => request.model.slug)).toEqual([MODEL_SLUG, MODEL_SLUG]);
    expect([sentReferenceBytes(0), sentReferenceBytes(1)]).toEqual([["nyx", "ilsa"], ["nyx"]]);
  });

  /**
   * PROTECTS (#687 review): a fallback rung is described on the row BEFORE it
   * runs, and the row loses any paid-output ids the previous rung recorded
   * before its download. The bad implementations: correcting only after the
   * chain ends, so a process that dies during the fallback rung's download
   * leaves a reclaimed row offering that rung's output under the primary
   * rung's prompt and provenance; and keeping the primary rung's early ids
   * after its download failed for good, so a death during the fallback rung
   * leaves an offer for an output that is gone. The write is guarded on the
   * row still being `pending`, so a row a sweep or a settle already left is
   * never rewritten from here.
   */
  it("describes a fallback rung on the row, without the previous rung's paid-output ids, before that rung runs", async () => {
    const updatesAtRun: number[] = [];
    mockTransport
      .mockImplementationOnce(async () => {
        updatesAtRun.push(updateCalls.length);
        return { ok: false, error: "Civitai output download failed (civitai_output_http_404; retry=deliberate)." };
      })
      .mockImplementationOnce(async () => {
        updatesAtRun.push(updateCalls.length);
        return { ok: true, image: Buffer.from("rendered") };
      });
    // The row as the primary rung left it: its paid-output ids, recorded
    // before a download that then failed for good.
    rowQueue.push([
      { meta: { model: `replicate/${MODEL_SLUG}`, render: { predictionId: "wf-multi", undeliveredOutputId: "blob-multi", modelSlug: MODEL_SLUG } } },
    ]);

    await renderResolvedScene(baseInput({}));

    // The row was rewritten after the primary rung and before the fallback ran.
    expect(updatesAtRun).toEqual([0, 1]);
    const described = updateCalls[0];
    expect(described?.prompt).not.toBe(pipelineCalls[0]?.asset.prompt);
    expect(described?.meta as Record<string, unknown>).not.toHaveProperty("render");
    expect((described?.meta as Record<string, unknown>)[RENDER_ATTEMPT_META_KEY]).toBe("edit");
    const guard = new PgDialect().sqlToQuery(whereCalls[0] as SQL);
    expect(guard.sql).toContain('"status"');
    expect(guard.params).toContain("pending");
  });

  /**
   * PROTECTS (PR #692 review): each rung records its paid output through its
   * OWN recorder, naming the rung, and the row names the rung that is running —
   * the primary at reserve, each fallback in its correction — so a slow record
   * from a rung the chain moved past is refused by the write's own guard
   * (`recordPendingRenderOutput`, whose SQL `assets.int.test.ts` owns). The
   * bad implementation records every rung through the pipeline's one
   * recorder, which names no rung, so nothing tells a late record apart.
   */
  it("records each rung's paid output under that rung's own attempt", async () => {
    mockTransport
      .mockImplementationOnce(async ({ model }) => {
        await recordPaidRenderOutput({ predictionId: "wf-multi", outputId: "blob-multi", modelSlug: model.slug });
        return { ok: false, error: "Civitai output download failed (civitai_output_http_404; retry=deliberate)." };
      })
      .mockImplementationOnce(async ({ model }) => {
        await recordPaidRenderOutput({ predictionId: "wf-edit", outputId: "blob-edit", modelSlug: model.slug });
        return { ok: true, image: Buffer.from("rendered") };
      });
    rowQueue.push([{ meta: { model: CIVITAI_QWEN_IMAGE_21_SLUG, [RENDER_ATTEMPT_META_KEY]: "multi_edit" } }]);

    await renderResolvedScene(baseInput({ profile: civitaiProfile }));

    expect(pipelineCalls[0]?.asset.meta?.[RENDER_ATTEMPT_META_KEY]).toBe("multi_edit");
    expect(mockTransport.mock.calls.map(([request]) => request.model.slug)).toEqual([
      CIVITAI_QWEN_IMAGE_21_SLUG,
      CIVITAI_QWEN_IMAGE_21_SLUG,
    ]);
    for (const [request] of mockTransport.mock.calls) {
      expect(request).not.toHaveProperty("recordPaidOutput");
    }
    const dialect = new PgDialect();
    const params = whereCalls.map((condition) => dialect.sqlToQuery(condition as SQL).params);
    // In order: the primary rung's record, the fallback's correction, the fallback's record.
    expect(params[0]).toContain("multi_edit");
    expect((updateCalls[1]?.meta as Record<string, unknown>)[RENDER_ATTEMPT_META_KEY]).toBe("edit");
    expect(params[2]).toContain("edit");
    expect(params[2]).not.toContain("multi_edit");
  });

  it.each([
    { error: "Civitai submit failed (civitai_submit_unconfirmed; retry=deliberate)", submission: "unknown" },
    {
      error: "Civitai output download failed (civitai_output_undelivered; retry=reconcile)",
      submission: "confirmed",
      predictionId: "wf-paid",
      undeliveredOutputId: "blob-paid",
    },
  ] as const)("stops after one Civitai dispatch with $submission submission", async (failure) => {
    const sink = new DiagnosticCollector();
    mockTransport.mockResolvedValueOnce({ ok: false, ...failure });
    let produced: ImageProduceResult | undefined;
    mockPipeline.mockImplementation(async (opts) => {
      produced = await opts.produce({ id: "img1" } as unknown as ImageRow);
      return { imageId: "img1", status: produced.ok ? "ready" : "failed" };
    });

    await renderResolvedScene(baseInput({ profile: civitaiProfile, sink }));

    expect(mockTransport).toHaveBeenCalledTimes(1);
    expect(mockTransport.mock.calls[0]?.[0].model.slug).toBe(CIVITAI_QWEN_IMAGE_21_SLUG);
    expect(sink.items.map(({ code }) => code)).toContain("images.scene_render.paid_attempt_stop");
    expect(sink.items.map(({ code }) => code)).not.toContain("images.scene_render.provider_fallback");
    expect(produced).toMatchObject({ ok: false, error: expect.stringContaining(failure.error) });
    if ("undeliveredOutputId" in failure) {
      expect(produced?.meta?.render).toMatchObject({
        predictionId: failure.predictionId,
        undeliveredOutputId: failure.undeliveredOutputId,
      });
    }
  });

  it.each([
    { acknowledgement: "a dropped connection", post: () => Promise.reject(new TypeError("fetch failed")) },
    { acknowledgement: "HTTP 503", post: () => Promise.resolve(new Response("temporarily unavailable", { status: 503 })) },
  ])("submits once and marks the scene failure after $acknowledgement", async ({ post }) => {
    const sink = new DiagnosticCollector();
    const actual = await vi.importActual<typeof import("./models")>("./models");
    mockTransport.mockImplementation(actual.renderWithModel);
    vi.mocked(replicateClient).mockReturnValue(createReplicateClient({
      apiToken: "test-token",
      safetyCheckerDisabled: true,
      predictionTimeoutMs: DEFAULT_PREDICTION_TIMEOUT_MS,
    }));
    const fetch = vi.fn(post);
    vi.stubGlobal("fetch", fetch);
    let produced: ImageProduceResult | undefined;
    mockPipeline.mockImplementation(async (opts) => {
      pipelineCalls.push(opts);
      produced = await opts.produce({ id: "img1" } as unknown as ImageRow);
      return { imageId: "img1", status: produced.ok ? "ready" : "failed" };
    });

    await renderResolvedScene(baseInput({
      profile: { ...profile, model: { ...profile.model, referenceTransport: "data_url" } },
      sink,
    }));

    expect(pipelineCalls[0]?.asset.meta?.[RENDER_ATTEMPT_META_KEY]).toBe("multi_edit");
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(fetch).toHaveBeenCalledWith(expect.stringMatching(/\/predictions$/), expect.objectContaining({ method: "POST" }));
    expect(sink.items.map(({ code }) => code)).toContain("images.scene_render.submit_unconfirmed");
    expect(sink.items.map(({ code }) => code)).not.toContain("images.scene_render.retry");
    expect(sink.items.map(({ code }) => code)).not.toContain("images.scene_render.provider_fallback");
    expect(produced).toMatchObject({
      ok: false,
      error: expect.stringContaining("Replicate did not confirm"),
      meta: { sceneSubmissionUnconfirmed: true, render: { predictionId: null } },
    });
  });

  it("an exhausted chain still records the LAST rung's attempt on the failed row", async () => {
    // The failure the row's error text describes is the last rung's — its
    // prediction id is what an operator traces, so the failed row keeps it.
    mockTransport
      .mockResolvedValueOnce({ ok: false, error: "multi boom", predictionId: "pred-multi" })
      .mockResolvedValueOnce({ ok: false, error: "edit boom", predictionId: "pred-edit" });
    // Capture what produce hands the pipeline — the failed row's meta channel.
    let produced: ImageProduceResult | undefined;
    mockPipeline.mockImplementation(async (opts) => {
      pipelineCalls.push(opts);
      produced = await opts.produce({ id: "img1" } as unknown as ImageRow);
      return { imageId: "img1", status: produced.ok ? "ready" : "failed" };
    });

    await renderResolvedScene(baseInput({}));
    expect(produced?.ok).toBe(false);
    expect(mockTransport).toHaveBeenCalledTimes(2);
    if (!produced || produced.ok) throw new Error("expected the exhausted scene chain to fail");
    expect(produced.error).toBe("every scene image provider failed: edit boom");
    // The deeper `edit` rung's attempt, not the primary `multi_edit` plan's.
    expect((produced.meta?.render as ResolvedImageAttempt | undefined)?.predictionId).toBe("pred-edit");
  });

  it("an unbound chain reports a pre-provider refusal instead of provider exhaustion", async () => {
    const unboundProfile: ResolvedImageProfile = {
      ...profile,
      model: imageModelSchema.parse({
        ...profile.model,
        id: "mdl-unbound-scene",
        slug: "test-only/unbound-scene",
      }),
    };
    const sink = new DiagnosticCollector();
    let produced: ImageProduceResult | undefined;
    mockPipeline.mockImplementation(async (opts) => {
      pipelineCalls.push(opts);
      produced = await opts.produce({ id: "img1" } as unknown as ImageRow);
      return { imageId: "img1", status: produced.ok ? "ready" : "failed" };
    });

    await renderResolvedScene(baseInput({ profile: unboundProfile, sink }));

    expect(mockTransport).not.toHaveBeenCalled();
    expect(produced?.ok).toBe(false);
    if (!produced || produced.ok) throw new Error("expected the unbound scene chain to fail");
    expect(produced.error).toBe("the selected image model cannot render this scene");
    expect(produced.error).not.toContain("provider");
    expect(sink.items.some((entry) => entry.code === "images.scene_render.program_unbound")).toBe(true);
    expect(sink.items.some((entry) => entry.code === "images.scene_render.no_attempt")).toBe(true);
  });

  /**
   * Codex P1 (PR #381), carried over to the cutover: the reserve-time row
   * records the PRIMARY rung's compiled program, and the fallback correction
   * rewrites the row to the winning rung — so it must replace that provenance
   * too. A row that kept the primary's `meta.promptProgram` beside the winning
   * rung's prompt would claim a world state and a program fingerprint that
   * describe a different render, which is exactly what provenance exists to
   * prevent. Pinned as: the corrected prompt differs from the reserved one, the
   * corrected row carries parseable program provenance, and the stale fragment
   * that was on the row did not survive the merge.
   *
   * It is also this file's end-to-end multi-subject scene (#256): a cast of two,
   * each realized from their own committed cut, folded into one digest and
   * compiled into one prompt. A seam that could only carry the focal would fail
   * here rather than silently describing one woman for a payload carrying two
   * faces.
   */
  it("a fallback correction replaces the reserve-time program provenance with the winning rung's", async () => {
    mockTransport
      .mockResolvedValueOnce({ ok: false, error: "multi boom" })
      .mockResolvedValueOnce({ ok: true, image: Buffer.from("rendered") });
    rowQueue.push([
      {
        meta: {
          model: `replicate/${MODEL_SLUG}`,
          [IMAGE_PROMPT_PROGRAM_META_KEY]: { stale: true },
        },
      },
    ]);

    await renderResolvedScene(baseInput({}));

    // Reserved beside the primary (multi_edit) rung's compiled prompt.
    const reservedPrompt = pipelineCalls[0]?.asset.prompt as string;
    expect(
      parseImagePromptProgramProvenance(pipelineCalls[0]?.asset.meta?.[IMAGE_PROMPT_PROGRAM_META_KEY]),
    ).not.toBeNull();
    // Both people are in the one prompt — the whole cast compiled, not the focal.
    // Read off each fixture's own disjoint vocabulary rather than their display
    // names: the scene lane offers the dialect no name for a subject the payload
    // carries an identity image of (`CHARACTER_LANE_SUBJECT_NAMING.scene`, #544
    // F2), and the fixtures are built so that a word nobody else could have
    // produced IS the attribution (`image-lane-probe.ts`).
    expect(reservedPrompt).toMatch(/platinum/i);
    expect(reservedPrompt).toMatch(/teal/i);

    // The corrected row describes the WINNING rung: a different compiled prompt,
    // its own parseable provenance, and no trace of the stale fragment.
    const corrected = updateCalls[0];
    expect(corrected).toBeDefined();
    const correctedPrompt = corrected?.prompt as string;
    expect(correctedPrompt).not.toBe(reservedPrompt);
    const correctedMeta = corrected?.meta as Record<string, unknown>;
    const provenance = parseImagePromptProgramProvenance(correctedMeta[IMAGE_PROMPT_PROGRAM_META_KEY]);
    expect(provenance).not.toBeNull();
    expect(correctedMeta[IMAGE_PROMPT_PROGRAM_META_KEY]).not.toMatchObject({ stale: true });
  });

  it("a pack-sourced PRIMARY anchor keeps its provenance across the same fallback", async () => {
    mockTransport
      .mockResolvedValueOnce({ ok: false, error: "multi boom" })
      .mockResolvedValueOnce({ ok: true, image: Buffer.from("rendered") });
    rowQueue.push([{ meta: { model: `replicate/${MODEL_SLUG}` } }]);

    await renderResolvedScene(
      baseInput({
        identityProvenance: [
          record("canonical_identity", LANE_PROBE_IMAGE_ID),
          record("canonical_identity", LANE_PROBE_SECOND_IMAGE_ID),
        ],
      }),
    );
    const correctedMeta = updateCalls[0]?.meta as Record<string, unknown>;
    expect(correctedMeta.identityReferences).toEqual([record("canonical_identity", LANE_PROBE_IMAGE_ID)]);
  });
});

/**
 * The one-reference-path invariant at the lane's transport seam: the references
 * a rung hands the render transport are exactly the slots its compiled prompt
 * numbers — the same images, in the prompt's order, and nothing the prompt does
 * not account for.
 *
 * Falsified against the rung's previous send, which re-derived a list from the
 * lane's own order and left every drop to the transport: offered a place the
 * profile's policy disallows, it handed the intent three references under a
 * prompt that numbered two. The transport then planned the three down to the
 * same two, which is exactly why nothing noticed — the agreement was a
 * coincidence of two call sites reducing the same list. The rung now sends the
 * program's own planned list, and this pins the payload as a property of the
 * prompt rather than of that coincidence.
 */
describe("renderResolvedScene reference payload", () => {
  it("uses the selected model's bare render when the scene has no anchors", async () => {
    const scene = laneProbeCastSceneRender();
    mockTransport.mockResolvedValueOnce({ ok: true, image: Buffer.from("rendered") });

    await renderResolvedScene(baseInput({
      ...scene,
      profile: civitaiProfile,
      references: scene.references.map(({ imageId: _imageId, ...reference }) => reference),
      referenceBuffers: new Map(),
    }));

    expect(mockTransport).toHaveBeenCalledTimes(1);
    expect(mockTransport.mock.calls[0]?.[0]).toMatchObject({
      model: { slug: CIVITAI_QWEN_IMAGE_21_SLUG },
      references: [],
    });
    expect(pipelineCalls[0]?.asset.meta?.[RENDER_ATTEMPT_META_KEY]).toBe("generate");
    expect(civitaiProfile.profile.operation).toBe("edit");
  });

  it("sends the multi rung exactly the slots its prompt numbers, in the prompt's order", async () => {
    mockTransport.mockResolvedValue({ ok: true, image: Buffer.from("rendered") });
    await renderResolvedScene(
      baseInput({
        // Capacity for all three, so only the policy can leave one out.
        profile: sceneProfile(3),
        ...withExtraReference(placeRef("img-place"), "place"),
      }),
    );

    const prompt = pipelineCalls[0]?.asset.prompt as string;
    // The SLOTS, in the prompt's own order. Who each one shows is the dialect's
    // reference binding rather than a display name on this lane (#544 F2), so
    // what this owns is that the prompt numbers exactly the images the payload
    // sends and nothing it does not account for.
    const numbered = [...prompt.matchAll(/Image (\d+) shows /g)].map((match) => Number(match[1]));
    expect(numbered).toEqual([1, 2]);

    expect(mockTransport).toHaveBeenCalledTimes(1);
    expect(mockTransport.mock.calls[0]?.[0]).toMatchObject({
      model: { slug: MODEL_SLUG },
      referenceRoles: ["identity", "identity"],
    });
    expect(sentReferenceBytes(0)).toEqual(["nyx", "ilsa"]);
    expect(mockTransport.mock.calls[0]?.[0]).not.toHaveProperty("executionPolicy");
  });
});

/**
 * The route's intimate reveal, per rung. A committed cut never carries intimate
 * anatomy — the visual-state selection keeps its consent gate shut in every
 * lane — so it reaches a compiled prompt only through the scene route's typed
 * projection, and only on a rung whose anchors permit it. Pinned at the lane
 * because the permission is the lane's: the seam projects whatever it is told,
 * and what it is told is `allowForIntimate` on the anchors.
 *
 * Falsified against the cutover's compiled path, which stated no intimate
 * anatomy on any rung — the uncensored rung drew a bare torso from nothing —
 * and against the naive fix of projecting the reveal into the cut itself, which
 * would state it on the moderated rung too.
 */
describe("renderResolvedScene intimate reveal", () => {
  it("states the exposed anatomy on a permitting rung and withholds a covered subject's skin", async () => {
    mockTransport.mockResolvedValue({ ok: true, image: Buffer.from("rendered") });
    await renderResolvedScene(baseInput({ ...laneProbeCastSceneRender({ bareFocal: true }) }));
    const prompt = pipelineCalls[0]?.asset.prompt as string;
    // Attribution is the fixtures' disjointness, not the sentence's subject: the
    // scene lane states no display name for a reference-anchored subject (#544
    // F2), and only the focal could have produced "puffy" or "ample" just as
    // only the bystander could have produced "inverted".
    // One subject's exposed anatomy is stated in ONE sentence (#544 F10), so the
    // pin is the values inside that sentence rather than a sentence-final period
    // only the last of them can carry.
    const anatomy = prompt.match(/[^.]*\bample bust\b[^.]*\./u)?.[0] ?? "";
    expect(anatomy).toContain("nipples: puffy"); // torso bare → skin stated
    // The registry words `breasts.size` as prose and gives the nipple vocabulary
    // no phrase, so one sentence carries both spellings (#547).
    expect(anatomy).toContain("an ample bust"); // shape reads through regardless
    expect(prompt).not.toContain("inverted"); // Ilsa's torso is covered → her skin is withheld
  });

  it("compiles the cut alone on a rung whose anchors forbid intimate detail", async () => {
    mockTransport.mockResolvedValue({ ok: true, image: Buffer.from("rendered") });
    const scene = laneProbeCastSceneRender({ bareFocal: true });
    await renderResolvedScene(
      baseInput({
        ...scene,
        references: scene.references.map((reference) => ({ ...reference, allowForIntimate: false })),
      }),
    );
    const prompt = pipelineCalls[0]?.asset.prompt as string;
    expect(prompt).not.toContain("nipples");
    // The SILHOUETTE is not what a forbidding rung withholds. `breasts.size`
    // reads through clothing (`imageReveal: "shape"`, `ordinarySilhouette`), so
    // it is the ORDINARY appearance route's claim and is stated on every rung;
    // the reveal above only replaces it with the same phrase where the route
    // permits (#547). What the permission decides is the SKIN, which is the
    // assertion above it. Pinned by phrase rather than by the retired
    // `breast size:` label form, which asserted a spelling this lane no longer
    // writes anywhere — true of any prompt, and therefore of none.
    expect(prompt).toMatch(/\bample bust\b/u);
    // Coverage is the wardrobe's truth, not intimate detail: stated on every rung.
    expect(prompt).toContain("bare at the torso");
  });

  /**
   * The gate is per RUNG, not per render, and this is the render that proves it:
   * one cut, one chain, two rungs that disagree. Ilsa's anchor forbids intimate
   * detail, so the multi rung — which renders only under the permission EVERY
   * character anchor gives — is moderated, while the single-anchor rung it falls
   * back to renders under the focal anchor alone, which permits.
   *
   * Falsified against the tempting simplification of deciding the permission
   * once per render and compiling every rung under it: whichever value that
   * render picked, one of these two prompts would be wrong.
   */
  it("decides the reveal per rung of ONE render — a moderated primary, a permitting fallback", async () => {
    mockTransport
      .mockResolvedValueOnce({ ok: false, error: "multi boom" })
      .mockResolvedValueOnce({ ok: true, image: Buffer.from("rendered") });
    rowQueue.push([{ meta: { model: `replicate/${MODEL_SLUG}` } }]);
    const scene = laneProbeCastSceneRender({ bareFocal: true });
    await renderResolvedScene(
      baseInput({
        ...scene,
        references: scene.references.map((reference) =>
          reference.name === LANE_PROBE_SECOND_NAME ? { ...reference, allowForIntimate: false } : reference,
        ),
      }),
    );
    // The reserved row carries the PRIMARY (multi) rung's prompt: moderated.
    expect(pipelineCalls[0]?.asset.prompt as string).not.toContain("nipples");
    // The correction carries the WINNING (single-anchor) rung's: permitting.
    expect(updateCalls[0]?.prompt as string).toContain("nipples: puffy");
  });
});

/**
 * A scene states no apparent age: its cast inherit their visible age from
 * their identity references, and the narrative/visual age split keeps
 * `identity.apparent_age` out of a scene prompt the way `profile.age` is kept
 * out of it (`age-context-separation.test.ts`). Applied on the compiled path
 * by the seam's lane policy (`CHARACTER_LANE_APPARENT_AGE.scene`), so it holds
 * on EVERY rung of one render — proved over a failing primary and its winning
 * fallback, the two rungs' prompts read side by side.
 *
 * Falsified against the compiled path before the policy, which synthesized the
 * adapter's age anchor for every lane: the same render read "Nyx appears in
 * the late twenties. Ilsa appears in the forties." on both rungs. The positive
 * control pins that the omission cost nobody their place in the prompt.
 */
describe("renderResolvedScene apparent age", () => {
  it("states no cast member's apparent age on any rung of one render", async () => {
    mockTransport
      .mockResolvedValueOnce({ ok: false, error: "multi boom" })
      .mockResolvedValueOnce({ ok: true, image: Buffer.from("rendered") });
    rowQueue.push([{ meta: { model: `replicate/${MODEL_SLUG}` } }]);
    await renderResolvedScene(baseInput({}));
    const prompts = [pipelineCalls[0]?.asset.prompt as string, updateCalls[0]?.prompt as string];
    expect(prompts).toHaveLength(2);
    for (const prompt of prompts) {
      // The two fixtures' bands, in the image vocabulary's words, and the
      // dialect's age clause itself — a rung that stated either would fail.
      expect(prompt).not.toMatch(/late twenties|forties|\bappears in\b/);
      // The positive control, by each fixture's own disjoint vocabulary — the
      // scene lane states no display name for a reference-anchored subject
      // (#544 F2), so a name is no longer the thing that says they are here.
      expect(prompt).toMatch(/platinum/i);
      expect(prompt).toMatch(/teal/i);
    }
  });
});

/**
 * Cast integrity: the cast a render compiles IS the cast it draws — the same
 * people, once each. The two lists arrive from different places (the cuts from
 * the visual assembly, the references from the lane's roster) and everything
 * downstream is derived from one or the other: the digest's subjects and
 * `subjectCount` from the cuts, the identity bindings from the references.
 *
 * Falsified against the render this replaces, which compiled whatever cuts it
 * was handed: a scene one cut short compiled a world digest one person short,
 * asserted that smaller `subjectCount`, and still sent the missing member's
 * identity reference — an internally inconsistent render that looks like a
 * successful picture of a different scene. The mirror faults are pinned beside
 * it because a one-way check would pass them: a cut nobody drew adds a body and
 * an identity lock the payload cannot honor, and a duplicated cut counts one
 * person twice.
 *
 * Pinned as: the refusal lands before provider spend, it names exactly the
 * people who disagree, and the reserved row stores no prompt for a cast that was
 * never going to be sent.
 */
describe("renderResolvedScene cast integrity", () => {
  it("refuses a two-person render whose second member has no committed cut", async () => {
    mockTransport.mockResolvedValue({ ok: true, image: Buffer.from("rendered") });
    const scene = laneProbeCastSceneRender();
    const sink = new DiagnosticCollector();

    await renderResolvedScene(baseInput({ ...scene, cast: scene.cast.slice(0, 1), sink }));

    expect(mockTransport).not.toHaveBeenCalled();
    expect(pipelineCalls[0]?.failedPrecondition).toContain(LANE_PROBE_SECOND_NAME);
    // The one-person prompt was never compiled, so the failed row carries none.
    expect(pipelineCalls[0]?.asset.prompt).toBe("");
    const refused = sink.items.filter((entry) => entry.code === "images.scene_render.cast_mismatch");
    expect(refused).toHaveLength(1);
    expect(refused[0]?.severity).toBe("error");
    expect(refused[0]?.context).toMatchObject({
      intended: 2,
      compiled: 1,
      missing: [LANE_PROBE_SECOND_SUBJECT_ID],
      extra: [],
      duplicated: [],
    });
  });

  it("refuses a three-person render missing the MIDDLE member's cut, blaming only them", async () => {
    mockTransport.mockResolvedValue({ ok: true, image: Buffer.from("rendered") });
    const scene = laneProbeCastSceneRender({ size: 3 });
    const sink = new DiagnosticCollector();
    // Nyx and Tobrek keep their cuts; Ilsa's is gone — a loss a check comparing
    // list lengths, or trusting cast order, would report against the wrong person.
    const cast = scene.cast.filter((slice) => slice.subjectId !== LANE_PROBE_SECOND_SUBJECT_ID);

    await renderResolvedScene(baseInput({ ...scene, cast, sink }));

    expect(mockTransport).not.toHaveBeenCalled();
    const precondition = pipelineCalls[0]?.failedPrecondition ?? "";
    expect(precondition).toContain(LANE_PROBE_SECOND_NAME);
    expect(precondition).not.toContain(LANE_PROBE_NAME);
    expect(precondition).not.toContain(LANE_PROBE_THIRD_NAME);
    expect(pipelineCalls[0]?.asset.prompt).toBe("");
    const refused = sink.items.filter((entry) => entry.code === "images.scene_render.cast_mismatch");
    expect(refused).toHaveLength(1);
    expect(refused[0]?.context).toMatchObject({
      intended: 3,
      compiled: 2,
      missing: [LANE_PROBE_SECOND_SUBJECT_ID],
      extra: [],
      duplicated: [],
    });
  });

  it("refuses a committed cut for a subject no reference draws", async () => {
    mockTransport.mockResolvedValue({ ok: true, image: Buffer.from("rendered") });
    const scene = laneProbeCastSceneRender({ size: 3 });
    const sink = new DiagnosticCollector();
    // Three cuts, two references: the prompt would describe Tobrek and assert a
    // cast of three while the payload carries two faces. Every INTENDED member
    // still has a cut, so a one-way check sees nothing wrong here.
    const references = scene.references.filter((reference) => reference.entityId !== LANE_PROBE_THIRD_SUBJECT_ID);

    await renderResolvedScene(baseInput({ ...scene, references, sink }));

    expect(mockTransport).not.toHaveBeenCalled();
    expect(pipelineCalls[0]?.failedPrecondition).toContain(LANE_PROBE_THIRD_NAME);
    expect(pipelineCalls[0]?.asset.prompt).toBe("");
    const refused = sink.items.filter((entry) => entry.code === "images.scene_render.cast_mismatch");
    expect(refused).toHaveLength(1);
    expect(refused[0]?.context).toMatchObject({
      intended: 2,
      compiled: 3,
      missing: [],
      extra: [LANE_PROBE_THIRD_SUBJECT_ID],
      duplicated: [],
    });
  });

  it("refuses a cast carrying two committed cuts for one person", async () => {
    mockTransport.mockResolvedValue({ ok: true, image: Buffer.from("rendered") });
    const scene = laneProbeCastSceneRender();
    const sink = new DiagnosticCollector();
    // Ilsa twice. Every intended member has a cut and no cut is a stranger, so
    // the fault is visible only to a check that matches the two lists person by
    // person: the digest would carry an extra body and the count would claim it.
    const cast = [...scene.cast, ...scene.cast.slice(1, 2)];

    await renderResolvedScene(baseInput({ ...scene, cast, sink }));

    expect(mockTransport).not.toHaveBeenCalled();
    expect(pipelineCalls[0]?.failedPrecondition).toContain(LANE_PROBE_SECOND_NAME);
    expect(pipelineCalls[0]?.asset.prompt).toBe("");
    const refused = sink.items.filter((entry) => entry.code === "images.scene_render.cast_mismatch");
    expect(refused).toHaveLength(1);
    expect(refused[0]?.context).toMatchObject({
      intended: 2,
      compiled: 3,
      missing: [],
      extra: [],
      duplicated: [LANE_PROBE_SECOND_SUBJECT_ID],
    });
  });
});

// ---------------------------------------------------------------------------
// Reference views
// ---------------------------------------------------------------------------

/** The accepted portrait Nyx's views are derived from, and the back view itself. */
const NYX_PORTRAIT_ID = "img-probe-nyx-portrait";
const NYX_BACK_VIEW_ID = "img-probe-nyx-back";

function backView(overrides: Partial<SceneRenderReferenceView> = {}): SceneRenderReferenceView {
  return {
    characterId: LANE_PROBE_SUBJECT_ID,
    imageId: NYX_BACK_VIEW_ID,
    sourceImageId: NYX_PORTRAIT_ID,
    angle: "back_full",
    wardrobe: "clothed",
    faceVisibility: "hidden",
    name: LANE_PROBE_NAME,
    description: "seen from behind, the same person",
    allowForIntimate: true,
    ...overrides,
  };
}

/** The probe scene plus one selected view and its bytes. */
function withReferenceView(view: SceneRenderReferenceView): Partial<RenderResolvedSceneInput> {
  const scene = laneProbeCastSceneRender();
  return {
    referenceViews: [view],
    referenceBuffers: new Map([...scene.referenceBuffers, [view.imageId, Buffer.from("back")]]),
  };
}

/** The probe's distinct byte markers in the order handed to the render transport. */
function sentReferenceBytes(call: number): string[] {
  return (mockTransport.mock.calls[call]?.[0].references ?? []).map((buffer) => buffer.toString());
}

/**
 * **Reference views under scarcity** (#316).
 *
 * The selection rule is pure and owned by
 * `contracts/images/reference-views.test.ts`; the consumability gate is owned by
 * `reference-view-consume.test.ts`. What only this layer can prove is what
 * happens to a selected view once it has to share a payload with the identity
 * anchors it stands beside: where it sits in the send order, when it may take an
 * anchor's slot, and whether the row's record of it survives a fallback.
 *
 * Every case is also the no-regression anchor: the render is the render it
 * always was, with one more image and one more meta key.
 */
describe("renderResolvedScene reference views", () => {
  it.each([2, 1])("binds a solo subject to the images actually sent at capacity %s", async (capacity) => {
    mockTransport.mockResolvedValue({ ok: true, image: Buffer.from("rendered") });
    const scene = laneProbeCastSceneRender();
    const view = backView({
      angle: "side_left",
      faceVisibility: "partial",
      description: "from their left side for profile and body proportions",
    });
    await renderResolvedScene(baseInput({
      ...withReferenceView(view),
      plan: { ...scene.plan, others: [] },
      references: scene.references.slice(0, 1),
      cast: scene.cast.slice(0, 1),
      profile: sceneProfile(capacity),
      sceneWardrobe: new Map([[LANE_PROBE_SUBJECT_ID, "empty"]]),
      referenceAppearanceRevisions: new Map([[LANE_PROBE_IMAGE_ID, "old-appearance-revision"]]),
    }));
    expect(sentReferenceBytes(0)).toEqual(capacity === 2 ? ["nyx", "back"] : ["nyx"]);
    const prompt = pipelineCalls[0]?.asset.prompt ?? "";
    expect(prompt).toContain("No garments are equipped");
    expect(prompt).toContain("not for pose, framing, or setting");
    expect(prompt).toMatch(/platinum/i);
    if (capacity === 2) {
      expect(prompt).toContain("Images 1 and 2");
      expect(prompt).toContain("from their left side");
    } else {
      expect(prompt).not.toContain("Image 2");
      expect(prompt).not.toContain("from their left side");
    }
  });

  it("sends the view BEHIND the identity anchors and records what it sent", async () => {
    mockTransport.mockResolvedValue({ ok: true, image: Buffer.from("rendered") });

    await renderResolvedScene(baseInput({ profile: sceneProfile(3), ...withReferenceView(backView()) }));

    // Anchors first — identity is what the cast ruling protects — then the view,
    // which is a second image of somebody the anchors already carry.
    expect(sentReferenceBytes(0)).toEqual(["nyx", "ilsa", "back"]);
    expect(pipelineCalls[0]?.asset.meta?.referenceViews).toEqual([
      {
        characterId: LANE_PROBE_SUBJECT_ID,
        angle: "back_full",
        wardrobe: "clothed",
        imageId: NYX_BACK_VIEW_ID,
        sourceImageId: NYX_PORTRAIT_ID,
        substitutedAnchor: false,
      },
    ]);
  });

  /**
   * Owner ruling: on a one-slot model a HIDDEN-face view takes the anchor's
   * place rather than losing to it. The anchor is a portrait, and a shot taken
   * from behind has no face in the frame for its face to lock — keeping it would
   * spend the only slot on the half of the person this picture does not contain.
   *
   * Falsified against the ordering alone: a view appended behind the anchors and
   * trimmed at capacity 1 sends `LANE_PROBE_IMAGE_ID` here, and records nothing.
   */
  it("a hidden-face view replaces the anchor when there is only one slot", async () => {
    mockTransport.mockResolvedValue({ ok: true, image: Buffer.from("rendered") });

    await renderResolvedScene(baseInput({ profile: sceneProfile(1), ...withReferenceView(backView()) }));

    expect(sentReferenceBytes(0)).toEqual(["back"]);
    expect(pipelineCalls[0]?.asset.meta?.referenceViews).toEqual([
      expect.objectContaining({ imageId: NYX_BACK_VIEW_ID, substitutedAnchor: true }),
    ]);
  });

  /**
   * The same honesty rule `meta.identityReferences` keeps: the row records the
   * views the WINNING rung sent. A single-reference fallback carries the anchor
   * alone, so the reserve-time claim about the view has to go — `meta` is what
   * the grading trial reads, and a claim about an image no provider saw poisons
   * a grade rather than merely misleading a reader.
   */
  it("a fallback rung that dropped the view removes it from the row", async () => {
    mockTransport
      .mockResolvedValueOnce({ ok: false, error: "multi boom" })
      .mockResolvedValueOnce({ ok: true, image: Buffer.from("rendered") });
    rowQueue.push([{ meta: { model: `replicate/${MODEL_SLUG}` } }]);

    await renderResolvedScene(baseInput({ profile: sceneProfile(3), ...withReferenceView(backView()) }));

    expect(pipelineCalls[0]?.asset.meta?.referenceViews).toHaveLength(1);
    const correctedMeta = updateCalls[0]?.meta as Record<string, unknown>;
    expect("referenceViews" in correctedMeta).toBe(false);
  });
});
