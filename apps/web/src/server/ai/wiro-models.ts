import { z } from "zod";
import { imageModelSchema, type ImageModel } from "@vesper/image-system";
import type { ImageProviderInputDescriptor, WIRO_SEEDREAM_55_MODELS } from "@vesper/image-system/catalog";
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
    categories: z.array(z.string()).optional(),
    parameters: z.array(z.object({ items: z.array(z.unknown()) })),
  })).length(1),
});

type WiroModel = (typeof wiroCatalog)[number];
export type WiroCatalogEntry = WiroModel | { slug: string; description: string; registered: true };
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
export function wiroModelFromDetail(entry: WiroCatalogEntry, payload: unknown): ImageModel | null {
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
  if (!prompt || !["text", "textarea"].includes(prompt.type)) return null;
  if (reference && reference.type !== "combinefileinput") return null;

  const registered = "registered" in entry;
  if (registered && fields.size !== items.length) return null;
  // New endpoints need positive image metadata, not just a prompt field.
  // Unknown task outputs must not be passed to the single-image transport.
  if (registered && !supportedRegisteredCategories(tool.categories ?? [])) return null;
  if (!registered && !reference) return null;
  const settings = "binding" in entry ? SEEDREAM_55_BINDINGS[entry.binding]
    : "registered" in entry ? registeredWiroSettings(fields)
    : LEGACY_MODEL_SETTINGS[entry.slug];
  const advanced = "binding" in entry ? entry.binding === "advanced"
    : registered && (fields.has("width") || fields.has("height"));
  if (registered && advanced && (!fields.has("width") || !fields.has("height"))) return null;
  const standard = "binding" in entry && entry.binding === "standard";
  const readsSchemaDefaults = "binding" in entry || registered;
  const declaredReferenceLimit = reference ? numberFromDetail(reference.maxFiles ?? reference.max) : undefined;
  if ("binding" in entry && reference && required(reference)) return null;
  if (readsSchemaDefaults && declaredReferenceLimit !== undefined && declaredReferenceLimit < 1) return null;
  const extraInput: Record<string, unknown> = {};
  for (const countField of ["maxImages", "numImages", "numOutputs", "numberOfImages"]) {
    const count = fields.get(countField);
    if (!count) continue;
    if (count.type === "select") {
      if (!modelOptions(count).includes("1")) return null;
      extraInput[countField] = "1";
    } else {
      if (!["int", "integer", "range", "number"].includes(count.type)) return null;
      const { minimum, maximum } = numericBounds(count, readsSchemaDefaults);
      if ((minimum ?? 1) > 1 || (maximum ?? 1) < 1) return null;
      extraInput[countField] = 1;
    }
  }

  const providerInputs: ImageProviderInputDescriptor[] = [
    { field: "prompt", type: "string", required: required(prompt), reserved: true },
  ];
  if (reference) providerInputs.push({ field: "inputImage", type: "array", required: required(reference), reserved: true });
  for (const field of settings.controls) {
    const item = fields.get(field);
    const requiredDimension = advanced && (field === "width" || field === "height");
    const standardResolution = standard && field === "resolution";
    if (registered && requiredDimension && item) {
      const { minimum, maximum } = numericBounds(item, true);
      if (minimum === undefined || maximum === undefined || minimum < 1 || maximum > 8192) return null;
    }
    const descriptor = item ? scalarControl(item, readsSchemaDefaults, requiredDimension) : null;
    if (requiredDimension && descriptor?.type !== "integer") return null;
    if (standardResolution && descriptor?.type !== "enum") return null;
    if (readsSchemaDefaults && field === "aspectRatio" && descriptor?.type !== "enum") continue;
    if (registered && field === "outputFormat") {
      if (descriptor?.type !== "enum" || !descriptor.enumValues) continue;
      if (descriptor.enumValues.some((format) => !["jpeg", "jpg", "png", "webp"].includes(format.toLowerCase()))) return null;
    }
    if (descriptor) providerInputs.push(descriptor);
  }
  const knownInputFields = [...providerInputs.map(({ field }) => field), ...Object.keys(extraInput)];
  if ([...fields.values()].some((item) => required(item) && !knownInputFields.includes(item.id))) return null;

  // Wiro does not expose an immutable revision for these endpoints.
  return imageModelSchema.parse({
    id: entry.slug,
    slug: entry.slug,
    label: entry.description,
    canGenerate: reference === undefined || !required(reference),
    canEdit: reference !== undefined,
    referenceField: "inputImage",
    maxReferences: reference ? Math.min(settings.references, Math.max(1, Math.floor(declaredReferenceLimit ?? settings.references))) : 0,
    forImageGenerator: true,
    forImageLab: false,
    sort: 1000,
    extraInput,
    advancedCapabilities: { knownInputFields, providerInputs },
    operatorWarning: "Wiro bench model. Account access, reference edits, mature-content behavior and output quality are unverified. Use synthetic references for verification.",
  });
}

// The generic binding only transports these reviewed scalar fields and a
// prompt plus optional inputImage files. Do not forward arbitrary tool inputs.
const REGISTERED_CONTROLS = ["width", "height", "resolution", "aspectRatio", "seed", "steps",
  "guidanceScale", "negativePrompt", "outputFormat", "background", "watermark"];

function registeredWiroSettings(fields: ReadonlyMap<string, DetailItem>): ModelSettings {
  return { references: 10, controls: REGISTERED_CONTROLS.filter((field) => fields.has(field)) };
}

const IMAGE_CATEGORIES = new Set(["image-generation", "image-to-image", "text-to-image", "image-editing"]);
function supportedRegisteredCategories(categories: readonly string[]): boolean {
  return categories.some((category) => IMAGE_CATEGORIES.has(category)) &&
    categories.every((category) => IMAGE_CATEGORIES.has(category) || category === "tool");
}

const CATALOG_CACHE_MS = 5 * 60_000;
const catalog = new Map<string, { expires: number; pending: Promise<ImageModel | null> }>();

/** No task submission: this only reads the exact endpoint's signed Tool Detail. */
export async function probeWiroCatalogEntry(entry: WiroCatalogEntry): Promise<ImageModel | null> {
  const [, slugowner, slugproject] = entry.slug.split("/");
  const detail = await wiroPost("/Tool/Detail", { slugowner, slugproject }).catch(() => null);
  return wiroModelFromDetail(entry, detail);
}

export async function loadWiroModels(entries: readonly WiroCatalogEntry[] = wiroCatalog): Promise<ImageModel[]> {
  if (!hasWiro()) return [];
  // Limit this cache to the endpoints in the current catalog (no arbitrary probe keys).
  const slugs = new Set(entries.map(({ slug }) => slug));
  for (const slug of catalog.keys()) if (!slugs.has(slug)) catalog.delete(slug);
  const models = await Promise.all(entries.map((entry) => {
    const cached = catalog.get(entry.slug);
    if (cached && cached.expires > Date.now()) return cached.pending;
    const pending = probeWiroCatalogEntry(entry).then((model) => {
      if (!model) log.warn("images", "Wiro model schema unavailable or unsupported", { model: entry.slug });
      return model;
    });
    catalog.set(entry.slug, { expires: Date.now() + CATALOG_CACHE_MS, pending });
    return pending;
  }));
  return models.filter((model) => model !== null);
}
