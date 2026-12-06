import { beforeEach, describe, expect, it, vi } from "vitest";
import sharp from "sharp";
import { imageModelSchema, type ImageModel } from "@vesper/image-system";
import { CIVITAI_FLUX2_KLEIN4B_SLUG } from "@vesper/image-system/catalog";
import type { ReplicateClient, ReplicateImageResult } from "@vesper/image-system/server/replicate";

/**
 * PROTECTS: the lab's "direct" probe (`runRealLabRender`, reached through
 * `labRenderer()`) is a SECOND, independent call site of the
 * `referencePreparationTarget` -> `prepareRenderReferences` pair that #626
 * fixed — the other being `renderWithModel` (`models.test.ts`). Before the
 * fix, every provider shared one hardcoded webp target, so a clean webp
 * reference reached Civitai byte-identical: accepted at every checkpoint
 * that could refuse it (upload, `whatif` preflight, workflow schedule), then
 * failed the render job silently with a full refund.
 *
 * `reference-preparation.test.ts` proves the shared function is correct in
 * isolation; `models.test.ts` proves ONE wrapper wires it correctly. Neither
 * would catch this wrapper's own wiring reverting to a hardcoded target,
 * because it is a separate call site. These exercise `labRenderer()`'s real
 * "direct" arm with a Civitai-slugged model and a real image buffer, with
 * only the transport (`replicateClient`) mocked — the same pattern
 * `models.test.ts` uses for `renderWithModel`.
 */

// The factory must name every `../ai` export this module graph binds, not only
// the ones the direct arm calls: a mocked module throws on access to a name it
// does not define, so an unnamed one turns a later edit to this arm into a
// confusing suite failure rather than a behavior failure.
vi.mock("../ai", () => ({
  replicateClient: vi.fn(),
  classifyImageFailure: vi.fn(),
  imageModelSentShape: vi.fn(),
  disableSafetyChecker: vi.fn(() => false),
}));

import { replicateClient } from "../ai";
import { labRenderer, type ImageLabRenderRequest } from "./image-lab-render";

const runModel = vi.fn<ReplicateClient["runRegistryImageModel"]>();

const client: ReplicateClient = {
  configured: true,
  safetyCheckerDisabled: false,
  runRegistryImageModel: runModel,
  runReplicatePreprocessor: async () => {
    throw new Error("unused in this suite");
  },
  probeReplicateModel: async () => {
    throw new Error("unused in this suite");
  },
};

/** A Civitai-classified slug — the fact `referencePreparationTarget` keys the
 * required jpeg reference format on. The direct arm forwards `aspect` and
 * `versionId` untouched, so neither needs to be a real negotiated value. */
function civitaiModel(): ImageModel {
  return imageModelSchema.parse({
    id: "civitai-klein-1",
    slug: CIVITAI_FLUX2_KLEIN4B_SLUG,
    label: "Civitai Klein Fixture",
    probedVersionId: "v1",
    canGenerate: true,
    canEdit: true,
  });
}

function directRequest(references: Buffer[]): ImageLabRenderRequest {
  return {
    mode: "direct",
    runId: "probe-civitai-klein",
    model: civitaiModel(),
    prompt: "  Use image two as a guide.  ",
    references: references.map((buffer, index) => ({ buffer, role: index === 0 ? "identity" : "pose" })),
    controlInput: { seed: 0, experimental_toggle: false },
    aspect: null,
    versionId: "v1",
  };
}

beforeEach(() => {
  runModel.mockReset();
  runModel.mockResolvedValue({ ok: true, image: Buffer.from("img") } satisfies ReplicateImageResult);
  vi.mocked(replicateClient).mockReturnValue(client);
});

describe("the lab's direct probe transport", () => {
  it("converts a clean webp reference to jpeg for a Civitai model, instead of shipping it unchanged", async () => {
    const webp = await sharp({ create: { width: 8, height: 8, channels: 3, background: { r: 10, g: 20, b: 30 } } })
      .webp()
      .toBuffer();
    const second = await sharp({ create: { width: 6, height: 10, channels: 3, background: { r: 40, g: 50, b: 60 } } })
      .png()
      .toBuffer();
    await labRenderer()(directRequest([webp, second]));
    expect(runModel).toHaveBeenCalledTimes(1);
    const [model, request] = runModel.mock.calls[0] ?? [];
    expect(model?.slug).toBe(CIVITAI_FLUX2_KLEIN4B_SLUG);
    expect(request).toMatchObject({
      prompt: "  Use image two as a guide.  ",
      controlInput: { seed: 0, experimental_toggle: false },
      aspect: null,
      versionId: "v1",
      // The transport guard is covered by the image-system package's mocked-HTTP test.
      policy: { references: "require_all" },
      executionPolicy: { startupBudgetMs: 480_000, renderBudgetMs: 180_000, maxStartupRetries: 1 },
    });
    expect(request?.controlInput).toEqual({ seed: 0, experimental_toggle: false });
    const sent = request?.references ?? [];
    const shapes = await Promise.all(sent.map(async ({ bytes }) => {
      const { width, height } = await sharp(bytes).metadata();
      return { width, height };
    }));
    expect(shapes).toEqual([{ width: 8, height: 8 }, { width: 6, height: 10 }]);
    // Before #626 this would be the SAME webp object, passed straight through
    // by this arm's own hardcoded target — exactly the byte-identical
    // reference Civitai accepted and then silently failed on. It must now be
    // re-encoded to jpeg.
    expect(sent.map(({ role }) => role)).toEqual(["identity", "pose"]);
    expect(sent.map(({ mediaType }) => mediaType)).toEqual(["image/jpeg", "image/jpeg"]);
    expect(sent[0]?.bytes).not.toEqual(webp);
  });

  it("fails the probe rather than shipping an unreadable reference to Civitai", async () => {
    await expect(labRenderer()(directRequest([Buffer.from("not an image")]))).rejects.toThrow(
      /could not be encoded to jpeg/,
    );
    // The transport must never see the request: for this provider, a paid
    // render lost to an unreadable reference is worse than refusing it before
    // submission (docs/resilience.md's degrade trade reverses here).
    expect(runModel).not.toHaveBeenCalled();
  });
});
