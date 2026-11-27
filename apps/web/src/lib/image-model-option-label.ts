import {
  baseImageModelSlug,
  type ImageLora,
  FAL_QWEN3_EDIT_SLUG,
  FAL_QWEN3_TEXT_SLUG,
  imageModelProvider,
  WIRO_IMAGE_MODELS,
  type ImageModelProvider,
} from "@vesper/image-system/catalog";
import type { ImageModel } from "@vesper/image-system";

const PROVIDER_LABELS: Record<ImageModelProvider, string> = {
  civitai: "Civitai",
  fal: "Fal.ai",
  replicate: "Replicate",
  wiro: "Wiro",
};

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
export function imageModelOptionLabel(model: ImageModel): string {
  const baseSlug = baseImageModelSlug(model.slug);
  const name = imageModelOptionName(model);
  const displayName =
    baseSlug === "replicate/qwen-image-2.1-lora" || name === model.slug || name === baseSlug
      ? imageModelNameFromSlug(baseSlug)
      : name;
  const provider = imageModelProvider(baseSlug);
  return provider === "wiro" ? displayName : `${displayName} (${PROVIDER_LABELS[provider]})`;
}

function imageModelNameFromSlug(slug: string): string {
  const baseSlug = baseImageModelSlug(slug);
  if (baseSlug === "replicate/qwen-image-2.1-lora") return "Qwen 2.1 Lora";
  if (baseSlug === FAL_QWEN3_TEXT_SLUG) return "Qwen Image 3 Text to Image";
  if (baseSlug === FAL_QWEN3_EDIT_SLUG) return "Qwen Image 3 Edit";
  const endpoint = baseSlug.split("/").at(-1) ?? baseSlug;
  return endpoint
    .split(/[-_]+/)
    .filter((part) => part.length > 0)
    .map((part) => (/^\d+(?:\.\d+)*$/.test(part) ? part : `${part.slice(0, 1).toUpperCase()}${part.slice(1)}`))
    .join(" ");
}

/** Resolve stored model slugs through the live registry with a readable legacy fallback. */
export function imageModelLabelForSlug(slug: string, models: readonly ImageModel[]): string {
  const baseSlug = baseImageModelSlug(slug);
  const model = models.find((candidate) => baseImageModelSlug(candidate.slug) === baseSlug);
  if (model !== undefined) return imageModelOptionLabel(model);
  const wiro = WIRO_IMAGE_MODELS.find((entry) => entry.slug === baseSlug);
  if (wiro) return wiro.label;
  return `${imageModelNameFromSlug(baseSlug)} (${PROVIDER_LABELS[imageModelProvider(baseSlug)]})`;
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
