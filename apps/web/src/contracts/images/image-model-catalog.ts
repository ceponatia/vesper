import { z } from "zod";
import { imageModelSchema, type ImageModel, type ImageProfileTask } from "@vesper/image-system";
import {
  baseImageModelSlug,
  FAL_QWEN3_EDIT_SLUG,
  FAL_QWEN3_TEXT_SLUG,
  imageModelProvider,
  WIRO_IMAGE_MODELS,
} from "@vesper/image-system/catalog";

// Exact endpoint keys are stable. Edit descriptions to rename these models in Vesper.
const wiroDescriptions = {
  "wiro/bytedance/seedream-5-5-uncensored-advanced": { description: "Seedream 5.5 Uncensored Advanced" },
  "wiro/bytedance/seedream-5-5": { description: "Seedream 5.5" },
  "wiro/bytedance/seedream-5-5-uncensored": { description: "Seedream 5.5 Uncensored" },
  "wiro/bytedance/seedream-5-5-advanced": { description: "Seedream 5.5 Advanced" },
  "wiro/bytedance/seedream-v5-lite-uncensored": { description: "Seedream v5 Lite Uncensored" },
  "wiro/bytedance/seedream-v4-5-uncensored": { description: "Seedream v4.5 Uncensored" },
  "wiro/qwen/qwen-image-2-1": { description: "Qwen Image 2.1" },
} satisfies Record<(typeof WIRO_IMAGE_MODELS)[number]["slug"], { description: string }>;

export const wiroCatalog = WIRO_IMAGE_MODELS.map((endpoint) => ({
  ...endpoint,
  ...wiroDescriptions[endpoint.slug],
}));

// Match the seeded label before applying a source description. Existing owner
// edits and newly registered endpoints retain their stored display names.
const seededDescriptions: Readonly<Record<string, { original: string; description: string } | undefined>> = {
  imgmdlqwen2512aaaaaaaaaa: { original: "Qwen Image 2512", description: "Qwen Image 2512" },
  imgmdlqwenedit2511aaaaaa: { original: "Qwen Image Edit 2511", description: "Qwen Image Edit 2511" },
  imgmdlseedream45aaaaaaaa: { original: "Seedream 4.5", description: "Seedream 4.5" },
  imgmdlseedream5liteaaaaa: { original: "Seedream 5 Lite", description: "Seedream 5 Lite" },
  imgmdlsd35largeaaaaaaaaa: { original: "Stable Diffusion 3.5 Large", description: "Stable Diffusion 3.5 Large" },
  imgmdlwan27imageproaaaaa: { original: "Wan 2.7 Image Pro", description: "Wan 2.7 Image Pro" },
  imgmdlnsfwfluxdevaaaaaaa: { original: "NSFW FLUX Dev", description: "NSFW FLUX Dev" },
  imgmdllikerealityponyaaa: { original: "LikeReality Pony v1", description: "LikeReality Pony v1" },
  imgmdlsdxlpulidaaaaaaaaa: { original: "SDXL PuLID", description: "SDXL PuLID" },
  imgmdlprunapimageaaaaaaa: { original: "Pruna P-Image", description: "Pruna P-Image" },
  imgmdlqwenimage2aaaaaaaa: { original: "Qwen Image 2", description: "Qwen Image 2" },
  imgmdlklein4baaaaaaaaaaa: { original: "FLUX.2 klein 4B", description: "FLUX.2 klein 4B" },
  imgmdlklein4bbaseaaaaaaa: { original: "FLUX.2 klein 4B Base", description: "FLUX.2 klein 4B Base" },
  imgmdlklein4bbaseloraaaa: { original: "FLUX.2 klein 4B Base LoRA", description: "FLUX.2 klein 4B Base LoRA" },
  imgmdlfluxkontextdevaaaa: { original: "FLUX.1 Kontext Dev", description: "FLUX.1 Kontext Dev" },
  imgmdlcivklein4baaaaaaa: { original: "FLUX.2 Klein 4B (Civitai v2)", description: "FLUX.2 Klein 4B v2" },
  imgmdlcivqwen21aaaaaaaa: { original: "Qwen Image 2.1 (Civitai)", description: "Qwen Image 2.1" },
};

export const catalogWorkflows = {
  generator: "Image Generator",
  pinnedLab: "Image Lab · pinned experiments",
  labComparison: "Image Lab · portrait comparison",
  labPortraitBaseline: "Image Lab · portrait baseline",
  labSceneBaseline: "Image Lab · scene baseline",
  scene: "Scene Image Generator",
  portrait: "Portrait Studio",
  variant: "Portrait Studio · New Variant",
  referenceViews: "Reference views",
  bareReferenceViews: "Unclothed reference views",
  item: "Item images",
  location: "Location images",
  chatLook: "Chat character images",
  chatPlace: "Chat place images",
  labFinishing: "Image Lab · finishing passes",
  faceRepair: "Face Repair",
  identityTrial: "Identity Trials",
  versionSmoke: "Version smoke test",
} as const;

export type CatalogWorkflow = keyof typeof catalogWorkflows;

// Pre-registry Venice HiDream picks have followed the scene default since the
// profile migration. "reference" is the stored scene default sentinel.
export const LEGACY_SCENE_DEFAULT_ALIAS = "venice-hidream";

export function isDefaultImageProfileSelection(
  task: ImageProfileTask,
  stored: string | null | undefined,
): boolean {
  return !stored || (task === "scene" && (stored === "reference" || stored === LEGACY_SCENE_DEFAULT_ALIAS));
}

/**
 * App-owned production requirements. Provider bindings own the signed fields;
 * this registry states the profile shape, lanes that can retain a receipt, and
 * the operations/reference minima each lane actually supplies.
 */
export const wiroProfileSpecs = {
  portrait: { key: "portrait-standard", operation: "generate", promptStrategy: "text_to_image_description", minimumReferences: 0, receipt: "portrait" },
  variant: { key: "variant-standard", operation: "edit", promptStrategy: "instruction_edit", minimumReferences: 1, receipt: "portrait" },
  scene: { key: "scene-standard", operation: "edit", promptStrategy: "instruction_edit", minimumReferences: 1, receipt: "gameplay" },
  item: { key: "item-standard", operation: "generate", promptStrategy: "text_to_image_description", minimumReferences: 0, receipt: "gameplay" },
  location: { key: "location-standard", operation: "generate", promptStrategy: "text_to_image_description", minimumReferences: 0, receipt: "gameplay" },
  chat_place: { key: "chat-place-standard", operation: "generate", promptStrategy: "text_to_image_description", minimumReferences: 0, receipt: "gameplay" },
  chat_look: { key: "chat-look-standard", operation: "edit", promptStrategy: "instruction_edit", minimumReferences: 1, receipt: "gameplay" },
} as const;

type WiroTask = keyof typeof wiroProfileSpecs;
export const wiroProfileTasks = Object.keys(wiroProfileSpecs) as WiroTask[];
export type WiroProfileTask = (typeof wiroProfileTasks)[number];

export function isWiroProfileTask(task: ImageProfileTask): task is WiroProfileTask {
  return Object.hasOwn(wiroProfileSpecs, task);
}

export function usesWiroGameplayAssetTask(task: ImageProfileTask): boolean {
  return isWiroProfileTask(task) && wiroProfileSpecs[task].receipt === "gameplay";
}

export const imageCatalogModelSchema = imageModelSchema.extend({
  enabled: z.boolean().default(true),
  description: z.string().min(1),
  unavailable: z.string().nullable().default(null),
  availableWiroProfileTasks: z.array(z.enum(wiroProfileTasks)).optional(),
  workflows: z.record(z.string(), z.string().nullable()).default({}),
});

export type ImageCatalogModel = z.infer<typeof imageCatalogModelSchema>;

const fallbackDescriptions: Readonly<Record<string, { description: string } | undefined>> = {
  "replicate/qwen-image-2.1-lora": { description: "Qwen 2.1 Lora" },
  "prunaai/firered-image-edit-1.1": { description: "FireRed Image Edit 1.1" },
  [FAL_QWEN3_TEXT_SLUG]: { description: "Qwen Image 3 Text to Image" },
  [FAL_QWEN3_EDIT_SLUG]: { description: "Qwen Image 3 Edit" },
};

const displayTokens = new Map([
  ["ai", "AI"], ["lora", "LoRA"], ["sdxl", "SDXL"], ["nsfw", "NSFW"],
  ["flux", "FLUX"], ["gpt", "GPT"], ["pulid", "PuLID"],
]);

/** Readable default for imported rows with no human label and historical endpoints. */
export function unnamedModelDescription(slug: string): string {
  const base = baseImageModelSlug(slug);
  const known = wiroDescriptions[base as keyof typeof wiroDescriptions]?.description ??
    fallbackDescriptions[base]?.description;
  if (known) return known;
  const endpoint = base.split("/").at(-1) ?? base;
  return endpoint.split(/[-_]+/).filter(Boolean).map((part) =>
    displayTokens.get(part.toLowerCase()) ?? `${part.charAt(0).toUpperCase()}${part.slice(1)}`,
  ).join(" ") || "Image model";
}

export function catalogDescription(model: Pick<ImageModel, "id" | "label" | "slug"> & { description?: string }): string {
  const description = model.description?.trim();
  if (description) return description;
  const label = model.label.trim();
  const seeded = seededDescriptions[model.id];
  if (seeded?.original === label) return seeded.description;
  const base = baseImageModelSlug(model.slug);
  const bareLabel = label.replace(/\s+\((?:Replicate|Wiro|Civitai|Fal(?:\.ai)?)\)$/i, "").toLowerCase();
  if (!bareLabel || [model.slug, base, base.split("/").at(-1)].some((key) => key?.toLowerCase() === bareLabel)) {
    return unnamedModelDescription(model.slug);
  }
  return label;
}

export const imageProviderNames = {
  civitai: "Civitai",
  fal: "Fal.ai",
  replicate: "Replicate",
  wiro: "Wiro",
};

export function catalogProviderName(slug: string): string {
  return imageProviderNames[imageModelProvider(slug)];
}
