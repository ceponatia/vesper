export const FAL_QWEN3_TEXT_SLUG = "alibaba/qwen-image-3/text-to-image";
export const FAL_QWEN3_EDIT_SLUG = "alibaba/qwen-image-3/edit";
export const CIVITAI_FLUX2_KLEIN4B_SLUG = "civitai/flux-2-klein-4b";
export const CIVITAI_QWEN_IMAGE_21_SLUG = "civitai/qwen-image-2.1";

/** Vesper-owned Civitai provider identities — exact slugs, never a prefix match. */
const CIVITAI_SLUGS: ReadonlySet<string> = new Set([CIVITAI_FLUX2_KLEIN4B_SLUG, CIVITAI_QWEN_IMAGE_21_SLUG]);

export const WIRO_SEEDREAM_55_MODELS = [
  { slug: "wiro/bytedance/seedream-5-5-uncensored-advanced", label: "Seedream 5.5 Uncensored Advanced", binding: "advanced" },
  { slug: "wiro/bytedance/seedream-5-5", label: "Seedream 5.5", binding: "standard" },
  { slug: "wiro/bytedance/seedream-5-5-uncensored", label: "Seedream 5.5 Uncensored", binding: "standard" },
  { slug: "wiro/bytedance/seedream-5-5-advanced", label: "Seedream 5.5 Advanced", binding: "advanced" },
] as const;

export const WIRO_IMAGE_MODELS = [
  ...WIRO_SEEDREAM_55_MODELS,
  { slug: "wiro/bytedance/seedream-v5-lite-uncensored", label: "Seedream v5 Lite Uncensored" },
  { slug: "wiro/bytedance/seedream-v4-5-uncensored", label: "Seedream v4.5 Uncensored" },
  { slug: "wiro/qwen/qwen-image-2-1", label: "Qwen Image 2.1 (Wiro)" },
] as const;

export type ImageModelProvider = "civitai" | "fal" | "replicate" | "wiro";

/**
 * Wiro owns the three-segment wiro/owner/project namespace. The host must
 * validate an endpoint's identity and schema separately before it can run.
 * Civitai's hosted lanes and retired Fal identities remain exact.
 */
export function imageModelProvider(slug: string): ImageModelProvider {
  if (/^wiro\/[a-z0-9][a-z0-9_-]*\/[a-z0-9][a-z0-9_-]*$/.test(slug)) return "wiro";
  if (CIVITAI_SLUGS.has(slug)) return "civitai";
  if (slug === FAL_QWEN3_TEXT_SLUG || slug === FAL_QWEN3_EDIT_SLUG) return "fal";
  return "replicate";
}
