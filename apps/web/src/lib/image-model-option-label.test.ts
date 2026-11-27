import { describe, expect, it } from "vitest";
import {
  imageLoraSchema,
  type ImageLora,
  CIVITAI_FLUX2_KLEIN4B_SLUG,
  FAL_QWEN3_EDIT_SLUG,
  FAL_QWEN3_TEXT_SLUG,
} from "@vesper/image-system/catalog";
import { imageModelSchema, type ImageModel } from "@vesper/image-system";
import { imageLoraOptionLabel, imageModelLabelForSlug, imageModelOptionLabel } from "./image-model-option-label";

/**
 * Kills the long picker-label defect: model options must not expose registry
 * presentation suffixes or provider slugs. Saved runs resolve a current
 * registry row when possible and never expose a pinned version hash.
 */

function model(overrides: Record<string, unknown> = {}): ImageModel {
  return imageModelSchema.parse({
    id: "fixture-model",
    slug: "black-forest-labs/flux-2-klein-4b",
    label: "Flux 2 Klein 4B",
    canGenerate: true,
    canEdit: false,
    ...overrides,
  });
}

function lora(overrides: Record<string, unknown> = {}): ImageLora {
  return imageLoraSchema.parse({
    id: "fixture-lora",
    label: "Qwen Image 3 Ink Wash",
    locatorType: "huggingface_repo",
    locator: "artist/qwen-ink-wash-lora",
    compatibleModelSlugs: [FAL_QWEN3_EDIT_SLUG],
    defaultScale: 1,
    minimumScale: 0,
    maximumScale: 2,
    ...overrides,
  });
}

const loraWeights = { field: "lora_weights", type: "string" } as const;
const loraScale = { field: "lora_scale", type: "number" } as const;
const PINNED_QWEN_LORA_SLUG = "replicate/qwen-image-2.1-lora:a0b1c2d3e4f5a6b7c8d9e0f1a2b3c4d5";

describe("imageModelOptionLabel", () => {
  it("shows the curated Qwen name and provider with its authored operation suffix", () => {
    expect(
      imageModelOptionLabel(
        model({ slug: FAL_QWEN3_TEXT_SLUG, label: "Qwen Image 3 — Text to Image" }),
      ),
    ).toBe("Qwen Image 3 — Text to Image (Fal.ai)");
  });

  it("preserves an authored Edit suffix", () => {
    expect(
      imageModelOptionLabel(
        model({
          slug: "black-forest-labs/flux-2-klein-4b:active-version",
          label: "Flux 2 Klein 4B — Edit",
          canEdit: true,
        }),
      ),
    ).toBe("Flux 2 Klein 4B — Edit (Replicate)");
  });

  it("keeps a meaningful LoRA variant name", () => {
    expect(
      imageModelOptionLabel(
        model({
          label: "Flux 2 Klein 4B Base LoRA",
          canEdit: true,
          advancedCapabilities: { controls: { loraWeights, loraScale } },
        }),
      ),
    ).toBe("Flux 2 Klein 4B Base LoRA (Replicate)");
  });

  it("preserves punctuation in an authored display name", () => {
    expect(
      imageModelOptionLabel(
        model({
          slug: CIVITAI_FLUX2_KLEIN4B_SLUG,
          label: "FLUX.2 klein 4B (Civitai LoRA)",
          advancedCapabilities: { controls: { loraWeights, loraScale } },
        }),
      ),
    ).toBe("FLUX.2 klein 4B (Civitai LoRA) (Civitai)");
  });

  it("does not derive display text from incomplete LoRA bindings", () => {
    expect(
      imageModelOptionLabel(
        model({
          label: "Incomplete Adapter",
          canEdit: true,
          advancedCapabilities: { controls: { loraWeights } },
        }),
      ),
    ).toBe("Incomplete Adapter (Replicate)");
  });

  it("labels a registered row independently of capability flags", () => {
    expect(
      imageModelOptionLabel(model({ label: "Metadata Only", canGenerate: false, canEdit: false })),
    ).toBe("Metadata Only (Replicate)");
  });

  it("gives unnamed endpoint rows a short name without exposing the provider slug or pin", () => {
    expect(imageModelOptionLabel(model({ slug: PINNED_QWEN_LORA_SLUG, label: PINNED_QWEN_LORA_SLUG })))
      .toBe("Qwen 2.1 Lora (Replicate)");
    expect(imageModelOptionLabel(model({ slug: "prunaai/firered-image-edit-1.1", label: "firered-image-edit-1.1" })))
      .toBe("FireRed Image Edit 1.1 (Replicate)");
    expect(imageModelOptionLabel(model({ slug: "artist/sdxl-portrait", label: "artist/sdxl-portrait" })))
      .toBe("SDXL Portrait (Replicate)");
  });

  it("uses an explicit description ahead of the stored label", () => {
    expect(
      imageModelOptionLabel(
        {
          ...model({ slug: PINNED_QWEN_LORA_SLUG, label: "Previous name" }),
          description: "Qwen 2.1 Lora",
        },
      ),
    ).toBe("Qwen 2.1 Lora (Replicate)");
  });
});

describe("imageModelLabelForSlug", () => {
  it("uses the live curated row for a pinned saved Qwen 2.1 LoRA run", () => {
    const qwen = model({
      slug: PINNED_QWEN_LORA_SLUG,
      label: "Qwen 2.1 Lora (Replicate)",
    });
    expect(imageModelLabelForSlug(qwen.slug, [qwen])).toBe("Qwen 2.1 Lora (Replicate)");
  });

  it("uses a readable Qwen fallback when an old saved run has no live row", () => {
    expect(
      imageModelLabelForSlug(
        PINNED_QWEN_LORA_SLUG,
        [],
      ),
    ).toBe("Qwen 2.1 Lora (Replicate)");
  });
});

describe("imageLoraOptionLabel", () => {
  it("removes a compatible model's repeated prefix while keeping the weights name", () => {
    const qwen = model({
      slug: `${FAL_QWEN3_EDIT_SLUG}:active-version`,
      label: "Qwen Image 3 — Edit",
      canEdit: true,
    });
    expect(imageLoraOptionLabel(lora(), [qwen])).toBe("Ink Wash");
    expect(imageLoraOptionLabel(lora({ label: "Landscape Lighting" }), [qwen])).toBe("Landscape Lighting");
  });

  it("shortens the seeded FLUX.2 RefControl weights using the compatible Base LoRA model's family name", () => {
    const kleinBaseLora = model({
      slug: "black-forest-labs/flux-2-klein-4b-base-lora",
      label: "FLUX.2 klein 4B Base LoRA",
      advancedCapabilities: { controls: { loraWeights, loraScale } },
    });
    const refControl = lora({
      label: "FLUX.2 klein 4B RefControl depth (pilot)",
      compatibleModelSlugs: ["black-forest-labs/flux-2-klein-4b-base-lora"],
    });
    expect(imageLoraOptionLabel(refControl, [kleinBaseLora])).toBe("RefControl depth (pilot)");
  });
});
