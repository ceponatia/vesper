import {
  baseImageModelSlug,
  type ImageLora,
} from "@vesper/image-system/catalog";
import type { ImageModel } from "@vesper/image-system";

import { catalogDescription, catalogProviderName, unnamedModelDescription } from "@/contracts/images/image-model-catalog";

/**
 * The registry label owns the model's name. Remove only presentation suffixes
 * that repeat the use/provider badge; never derive an invented name from a slug
 * or replace the operator's curated label with adapter-family text.
 */
export function imageModelOptionName(model: ImageModel): string {
  let name = model.label.trim();
  name = name.replace(/\s+[—–-]\s+(?:[a-f\d]{16,}|[\w.-]+\/[\w./-]+(?::[a-f\d]{16,})?)$/i, "");
  name = name.replace(/\s*:\s*[a-f\d]{16,}$/i, "");
  name = name.replace(/\s+[—–-]\s+(?:Text to Image|Edit)$/i, "");
  name = name.replace(/\s+\((?:Civitai|Replicate|Fal(?:\.ai)?)\)$/i, "");
  name = name.replace(/\s+\((?:Civitai|Replicate|Fal(?:\.ai)?)\s+LoRA\)$/i, " LoRA");
  return name;
}

/** The compact, user-facing model name used anywhere an Image Generator model is named. */
export function imageModelOptionLabel(model: ImageModel & { description?: string }): string {
  const name = catalogDescription(model);
  const provider = catalogProviderName(model.slug);
  return name.endsWith(` (${provider})`) ? name : `${name} (${provider})`;
}

/** Resolve stored model slugs through the live registry with a readable legacy fallback. */
export function imageModelLabelForSlug(slug: string, models: readonly ImageModel[]): string {
  const baseSlug = baseImageModelSlug(slug);
  const model = models.find((candidate) => candidate.slug === slug);
  if (model !== undefined) return imageModelOptionLabel(model);
  return `${unnamedModelDescription(baseSlug)} (${catalogProviderName(baseSlug)})`;
}

/**
 * A curated LoRA's own label may start with its compatible model's name.
 * In a model-scoped picker, that repeated prefix hides the useful weights name.
 * Keep the library record, option id and compatibility rules untouched.
 */
export function imageLoraOptionLabel(lora: ImageLora, models: readonly ImageModel[]): string {
  const label = lora.label.trim();
  const compatibleNames = models
    .filter((model) => lora.compatibleModelSlugs.includes(baseImageModelSlug(model.slug)))
    .flatMap((model) => {
      const name = imageModelOptionName(model);
      const withoutLora = name.replace(/\s+LoRA$/i, "");
      // A Base-LoRA endpoint may share the family name with weights that are
      // not themselves labeled "Base" (the seeded FLUX.2 RefControl LoRA).
      const familyName = withoutLora.replace(/\s+Base$/i, "");
      return [...new Set([name, withoutLora, familyName])];
    })
    .sort((left, right) => right.length - left.length);
  for (const name of compatibleNames) {
    if (label.toLocaleLowerCase().startsWith(`${name.toLocaleLowerCase()} `)) {
      const remainder = label.slice(name.length).trim();
      if (remainder.length > 0) return remainder;
    }
  }
  return label;
}
