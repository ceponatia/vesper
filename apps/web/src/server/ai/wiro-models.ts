import { z } from "zod";
import { imageModelSchema, type ImageModel } from "@vesper/image-system";
import {
  type ImageProviderInputDescriptor,
  type WIRO_SEEDREAM_55_MODELS,
} from "@vesper/image-system/catalog";
import { wiroCatalog } from "@/contracts/images/image-model-catalog";
import { log } from "@/server/log";
import { hasWiro, wiroPost } from "./wiro";

const detailItem = z.object({
  id: z.string(),
  type: z.string(),
  required: z.union([z.boolean(), z.literal(0), z.literal(1), z.literal("0"), z.literal("1"), z.literal("true"), z.literal("false")]).optional(),
  min: z.unknown().optional(),
  max: z.unknown().optional(),
  minvalue: z.unknown().optional(),
  maxvalue: z.unknown().optional(),
  defaultvalue: z.unknown().optional(),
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

type WiroModel = (typeof wiroCatalog)[number];
type Seedream55Model = (typeof WIRO_SEEDREAM_55_MODELS)[number];
type DetailItem = z.infer<typeof detailItem>;

interface ModelSettings {
  references: number;
  controls: readonly string[];
}

const SEEDREAM_55_OUTPUT_CONTROLS = ["outputType", "outputFormat", "background", "watermark"];
const SEEDREAM_55_BINDINGS: Record<Seedream55Model["binding"], ModelSettings> = {
  standard: { references: 1, controls: ["resolution", "aspectRatio", ...SEEDREAM_55_OUTPUT_CONTROLS] },
  advanced: { references: 10, controls: ["width", "height", ...SEEDREAM_55_OUTPUT_CONTROLS] },
};
const LEGACY_MODEL_SETTINGS: Record<Exclude<WiroModel, Seedream55Model>["slug"], ModelSettings> = {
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

function numericBounds(item: DetailItem, useSchemaBounds: boolean) {
  return {
    minimum: (useSchemaBounds ? numberFromDetail(item.minvalue) : undefined) ?? numberFromDetail(item.min),
    maximum: (useSchemaBounds ? numberFromDetail(item.maxvalue) : undefined) ?? numberFromDetail(item.max),
  };
}

function booleanFromDetail(value: unknown): boolean | undefined {
  if (value === true || value === "true" || value === 1 || value === "1") return true;
  if (value === false || value === "false" || value === 0 || value === "0") return false;
  return undefined;
}

function scalarControl(item: DetailItem, readSchemaDefaults: boolean, dimension: boolean): ImageProviderInputDescriptor | null {
  const base = { field: item.id, required: dimension || required(item), reserved: false };
  const defaultValue = readSchemaDefaults ? item.defaultvalue : undefined;
  if (item.type === "textarea" || item.type === "text") {
    return { ...base, type: "string", ...(typeof defaultValue === "string" ? { default: defaultValue } : {}) };
  }
  if (item.type === "boolean" || item.type === "checkbox") {
    const defaultBoolean = booleanFromDetail(defaultValue);
    return { ...base, type: "boolean", ...(defaultBoolean === undefined ? {} : { default: defaultBoolean }) };
  }
  if (["range", "integer", "int", "number", "float"].includes(item.type)) {
    const bounds = numericBounds(item, readSchemaDefaults);
    // Without individual bounds the documented area and aspect ratio permit 240–8,601 per side.
    const minimum = bounds.minimum ?? (dimension ? 240 : undefined);
    const maximum = bounds.maximum ?? (dimension ? 8601 : undefined);
    if (minimum === undefined || maximum === undefined || minimum > maximum) return null;
    const type = item.type === "float" || item.id === "guidanceScale" ? "number" : "integer";
    // Keep the bench's square starting size when Wiro supplies no dimension default.
    const numericDefault = numberFromDetail(defaultValue) ?? (dimension ? 1024 : undefined);
    return {
      ...base, type, minimum, maximum,
      ...(numericDefault !== undefined && numericDefault >= minimum && numericDefault <= maximum &&
        (type === "number" || Number.isInteger(numericDefault))
        ? { default: numericDefault }
        : {}),
    };
  }
  if (item.type !== "select") return null;
  const enumValues = modelOptions(item);
  const defaultOption = typeof defaultValue === "string" || typeof defaultValue === "number" || typeof defaultValue === "boolean"
    ? String(defaultValue) : undefined;
  return enumValues.length === 0 ? null : {
    ...base, type: "enum", enumValues,
    ...(defaultOption !== undefined && enumValues.includes(defaultOption) ? { default: defaultOption } : {}),
  };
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

  const seedream55 = "binding" in entry;
  if (seedream55 && required(reference)) return null;
  const { controls, references } = seedream55 ? SEEDREAM_55_BINDINGS[entry.binding] : LEGACY_MODEL_SETTINGS[entry.slug];
  const declaredReferenceLimit = numberFromDetail(reference.maxFiles ?? reference.max);
  if (seedream55 && declaredReferenceLimit !== undefined && declaredReferenceLimit < 1) return null;
  const extraInput: Record<string, unknown> = {};
  for (const countField of ["maxImages", "numImages", "numOutputs", "numberOfImages"]) {
    const count = fields.get(countField);
    if (!count) continue;
    if (count.type === "select") {
      if (!modelOptions(count).includes("1")) return null;
      extraInput[countField] = "1";
    } else {
      if (!["int", "integer", "range", "number"].includes(count.type)) return null;
      const { minimum, maximum } = numericBounds(count, seedream55);
      if ((minimum ?? 1) > 1 || (maximum ?? 1) < 1) return null;
      extraInput[countField] = 1;
    }
  }

  const providerInputs: ImageProviderInputDescriptor[] = [
    { field: "prompt", type: "string", required: required(prompt), reserved: true },
    { field: "inputImage", type: "array", required: required(reference), reserved: true },
  ];
  for (const field of controls) {
    const item = fields.get(field);
    const requiredDimension = seedream55 && entry.binding === "advanced" && (field === "width" || field === "height");
    const standardResolution = seedream55 && entry.binding === "standard" && field === "resolution";
    const descriptor = item ? scalarControl(item, seedream55, requiredDimension) : null;
    if (requiredDimension && descriptor?.type !== "integer") return null;
    if (standardResolution && descriptor?.type !== "enum") return null;
    if (seedream55 && field === "aspectRatio" && descriptor?.type !== "enum") continue;
    if (descriptor) providerInputs.push(descriptor);
  }
  const knownInputFields = [...providerInputs.map(({ field }) => field), ...Object.keys(extraInput)];
  if ([...fields.values()].some((item) => required(item) && !knownInputFields.includes(item.id))) return null;

  // Wiro does not expose an immutable revision for these endpoints.
  return imageModelSchema.parse({
    id: entry.slug,
    slug: entry.slug,
    label: entry.description,
    canGenerate: !required(reference),
    canEdit: true,
    referenceField: "inputImage",
    maxReferences: Math.min(references, Math.max(1, Math.floor(declaredReferenceLimit ?? references))),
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

export async function loadWiroModels(): Promise<ImageModel[]> {
  if (!hasWiro()) return [];
  if (catalog && catalog.expires > Date.now()) return catalog.pending;
  const pending = Promise.all(wiroCatalog.map(async (entry) => {
    const [, slugowner, slugproject] = entry.slug.split("/");
    const detail = await wiroPost("/Tool/Detail", { slugowner, slugproject }).catch(() => null);
    const model = wiroModelFromDetail(entry, detail);
    if (!model) log.warn("images", "Wiro model schema unavailable or unsupported", { model: entry.slug });
    return model;
  })).then((models) => models.filter((model) => model !== null));
  catalog = { expires: Date.now() + CATALOG_CACHE_MS, pending };
  return pending;
}
