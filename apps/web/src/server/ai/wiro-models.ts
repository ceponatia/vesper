import { z } from "zod";
import { imageModelSchema, type ImageModel } from "@vesper/image-system";
import { type ImageProviderInputDescriptor, WIRO_IMAGE_MODELS } from "@vesper/image-system/catalog";
import { log } from "@/server/log";
import { hasWiro, wiroPost } from "./wiro";

const detailItem = z.object({
  id: z.string(),
  type: z.string(),
  required: z.union([z.boolean(), z.literal(0), z.literal(1), z.literal("0"), z.literal("1"), z.literal("true"), z.literal("false")]).optional(),
  min: z.unknown().optional(),
  max: z.unknown().optional(),
  maxFiles: z.unknown().optional(),
  options: z.unknown().optional(),
  values: z.unknown().optional(),
}).loose();
const toolDetail = z.object({
  result: z.literal(true),
  errors: z.array(z.never()).length(0),
  tool: z.array(z.object({
    slugowner: z.string(),
    slugproject: z.string(),
    cleanslugowner: z.string().optional(),
    cleanslugproject: z.string().optional(),
    parameters: z.array(z.object({ items: z.array(z.unknown()) })),
  })).length(1),
});

type WiroModel = (typeof WIRO_IMAGE_MODELS)[number];
type DetailItem = z.infer<typeof detailItem>;

const MODEL_SETTINGS: Record<WiroModel["slug"], { references: number; controls: readonly string[] }> = {
  "wiro/bytedance/seedream-5-5-uncensored-advanced": {
    references: 10, controls: ["width", "height", "outputType", "outputFormat", "background", "watermark"],
  },
  "wiro/bytedance/seedream-v5-lite-uncensored": {
    references: 14, controls: ["watermark", "resolution", "aspectRatio"],
  },
  "wiro/bytedance/seedream-v4-5-uncensored": {
    references: 14, controls: ["watermark", "resolution", "aspectRatio"],
  },
  "wiro/qwen/qwen-image-2-1": {
    references: 10, controls: ["negativePrompt", "aspectRatio", "resolution", "width", "height", "seed", "steps", "guidanceScale"],
  },
};

function numberFromDetail(value: unknown): number | undefined {
  if (typeof value !== "number" && (typeof value !== "string" || value.trim() === "")) return undefined;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : undefined;
}

function modelOptions(item: DetailItem): string[] {
  const parsed = z.array(z.union([
    z.string(), z.number(), z.object({ value: z.union([z.string(), z.number(), z.boolean()]) }),
  ])).safeParse(item.options ?? item.values);
  return parsed.success ? parsed.data.map((entry) => String(typeof entry === "object" ? entry.value : entry)) : [];
}

function required(item: DetailItem): boolean {
  return item.required === true || item.required === 1 || item.required === "1" || item.required === "true";
}

function scalarControl(item: DetailItem, defaultDimension?: number): ImageProviderInputDescriptor | null {
  const base = { field: item.id, required: required(item), reserved: false };
  if (item.type === "textarea" || item.type === "text") return { ...base, type: "string" };
  if (item.type === "boolean" || item.type === "checkbox") return { ...base, type: "boolean" };
  if (["range", "integer", "int", "number", "float"].includes(item.type)) {
    const minimum = numberFromDetail(item.min) ?? (defaultDimension === undefined ? undefined : 240);
    const maximum = numberFromDetail(item.max) ?? (defaultDimension === undefined ? undefined : 8601);
    if (minimum === undefined || maximum === undefined || minimum > maximum) return null;
    const type = item.type === "float" || item.id === "guidanceScale" ? "number" : "integer";
    return {
      ...base, type, minimum, maximum,
      ...(defaultDimension !== undefined && defaultDimension >= minimum && defaultDimension <= maximum
        ? { default: defaultDimension }
        : {}),
    };
  }
  if (item.type !== "select") return null;
  const enumValues = modelOptions(item);
  return enumValues.length === 0 ? null : { ...base, type: "enum", enumValues };
}

/** A catalog row is offered only if its own provider schema supports this lane's wire contract. */
export function wiroModelFromDetail(entry: WiroModel, payload: unknown): ImageModel | null {
  const result = toolDetail.safeParse(payload);
  const tool = result.success ? result.data.tool[0] : undefined;
  if (!tool) return null;
  const modelSlug = `wiro/${tool.cleanslugowner ?? tool.slugowner}/${tool.cleanslugproject ?? tool.slugproject}`;
  if (modelSlug !== entry.slug) return null;

  const items = tool.parameters.flatMap(({ items }) => items.map((item) => detailItem.safeParse(item)));
  if (items.some((item) => !item.success)) return null;
  const fields = new Map(items.flatMap((item) => item.success ? [[item.data.id, item.data] as const] : []));
  const prompt = fields.get("prompt");
  const reference = fields.get("inputImage");
  if (!prompt || !["text", "textarea"].includes(prompt.type) || reference?.type !== "combinefileinput") return null;

  const { controls, references } = MODEL_SETTINGS[entry.slug];
  const advancedSeedream = entry.slug === "wiro/bytedance/seedream-5-5-uncensored-advanced";
  const extraInput: Record<string, unknown> = {};
  for (const countField of ["maxImages", "numImages", "numOutputs", "numberOfImages"]) {
    const count = fields.get(countField);
    if (!count) continue;
    if (count.type === "select") {
      if (!modelOptions(count).includes("1")) return null;
      extraInput[countField] = "1";
    } else {
      if (!["int", "integer", "range", "number"].includes(count.type)) return null;
      if ((numberFromDetail(count.min) ?? 1) > 1 || (numberFromDetail(count.max) ?? 1) < 1) return null;
      extraInput[countField] = 1;
    }
  }

  const providerInputs: ImageProviderInputDescriptor[] = [
    { field: "prompt", type: "string", required: required(prompt), reserved: true },
    { field: "inputImage", type: "array", required: required(reference), reserved: true },
  ];
  for (const field of controls) {
    const item = fields.get(field);
    const requiredDimension = advancedSeedream && (field === "width" || field === "height");
    const descriptor = item ? scalarControl(item, requiredDimension ? 1024 : undefined) : null;
    if (requiredDimension && descriptor?.type !== "integer") return null;
    if (descriptor) providerInputs.push(requiredDimension ? { ...descriptor, required: true } : descriptor);
  }
  const knownInputFields = [...providerInputs.map(({ field }) => field), ...Object.keys(extraInput)];
  if ([...fields.values()].some((item) => required(item) && !knownInputFields.includes(item.id))) return null;

  // Wiro does not expose an immutable revision for these endpoints.
  return imageModelSchema.parse({
    id: entry.slug,
    slug: entry.slug,
    label: entry.label,
    canGenerate: !required(reference),
    canEdit: true,
    referenceField: "inputImage",
    maxReferences: Math.min(references, Math.max(1, Math.floor(numberFromDetail(reference.maxFiles ?? reference.max) ?? references))),
    forImageGenerator: true,
    forImageLab: false,
    sort: 1000,
    extraInput,
    advancedCapabilities: { knownInputFields, providerInputs },
    operatorWarning: "Wiro bench model. Account access, reference edits, mature-content behavior and output quality are unverified. Use synthetic references for verification.",
  });
}

const CATALOG_CACHE_MS = 5 * 60_000;
let catalog: { expires: number; pending: Promise<ImageModel[]> } | undefined;

export async function loadWiroGeneratorModels(): Promise<ImageModel[]> {
  if (!hasWiro()) return [];
  if (catalog && catalog.expires > Date.now()) return catalog.pending;
  const pending = Promise.all(WIRO_IMAGE_MODELS.map(async (entry) => {
    const [, slugowner, slugproject] = entry.slug.split("/");
    const detail = await wiroPost("/Tool/Detail", { slugowner, slugproject });
    const model = wiroModelFromDetail(entry, detail);
    if (!model) log.warn("images", "Wiro model schema unavailable or unsupported", { model: entry.slug });
    return model;
  })).then((models) => models.filter((model) => model !== null));
  catalog = { expires: Date.now() + CATALOG_CACHE_MS, pending };
  return pending;
}
