import {
  LAYERIZE_DEFAULT_OUTPUTS,
  LAYERIZE_MAX_OUTPUTS,
  LAYERIZE_MAX_PROMPT_LENGTH,
  LAYERIZE_MIN_OUTPUTS,
  SEEDREAM_LAYERIZE_MODEL,
} from "../layerize";

export const LAYERIZE_SOURCE_LIMITS = { minPixels: 262_144, maxPixels: 36_000_000, maxBytes: 30_000_000, maxRatio: 16 } as const;
const MAX_MANIFEST_BYTES = 1024 * 1024;
const MAX_FILE_BYTES = 32 * 1024 * 1024;
const MAX_RESULT_BYTES = 256 * 1024 * 1024;

interface RasterSize {
  width: number;
  height: number;
}

export interface LayerizeRasterInfo extends RasterSize {
  format: string;
  hasAlpha: boolean;
  pages: number;
  orientation: number;
}

interface LayerizeFile extends RasterSize {
  bytes: Uint8Array;
  format: "png" | "jpeg";
}

interface LayerizePlacement extends RasterSize {
  x: number;
  y: number;
  order: number;
  name?: string;
  description?: string;
}

export interface LayerizeResult {
  base: LayerizeFile;
  /** Each entry carries its own placement. Draw the entries in ascending order. */
  layers: { file: LayerizeFile; placement: LayerizePlacement }[];
  canvas: RasterSize;
}

type TaskFailure = { ok: false; error: string; predictionId?: string; receiptUnacknowledged?: true };
type TaskResult = TaskFailure | { ok: true; predictionId: string; outputs: unknown };

export interface WiroLayerizeBinding {
  /** The host submits once and handles any required receipt checkpoint before polling. */
  runTask(path: string, body: FormData): Promise<TaskResult>;
  /** The host enforces its network allowlist, rejects redirects and bounds the download. */
  downloadFile(url: string, signal: AbortSignal, maxBytes: number): Promise<Uint8Array | null>;
  /** Decode the raster fully. Return null for unreadable data. */
  inspectRaster(bytes: Uint8Array): Promise<LayerizeRasterInfo | null>;
}

export interface LayerizeRequest {
  /** One prepared, orientation-normalized still PNG. */
  source: Uint8Array;
  prompt?: string;
  maxOutputs?: number;
}

export type LayerizeOutcome =
  | { ok: true; predictionId: string; result: LayerizeResult }
  | { ok: false; reason: "invalid_request" | "invalid_source" }
  | ({ reason: "provider_failed" } & TaskFailure)
  | { ok: false; reason: "invalid_output"; predictionId: string };

type TaskFile = { url: string; format: "json" | "png" | "jpeg"; size?: number };
type RasterTaskFile = TaskFile & { format: "png" | "jpeg" };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function onlyKeys(value: Record<string, unknown>, allowed: readonly string[]): boolean {
  return Object.keys(value).every((key) => allowed.includes(key));
}

function nonnegativeInt(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function stillRaster(info: LayerizeRasterInfo): boolean {
  return nonnegativeInt(info.width) && info.width > 0 && nonnegativeInt(info.height) && info.height > 0 &&
    info.pages === 1 && info.orientation === 1;
}

function fileUrl(value: unknown): URL | null {
  if (typeof value !== "string") return null;
  const url = URL.parse(value);
  return url?.protocol === "https:" && !url.username && !url.password && !url.hash ? url : null;
}

function taskFiles(outputs: unknown, maxOutputs: number): TaskFile[] | null {
  if (!Array.isArray(outputs) || outputs.length < 3 || outputs.length > maxOutputs + 1) return null;
  const files: TaskFile[] = [];
  const names = new Set<string>();
  const urls = new Set<string>();
  for (const value of outputs as unknown[]) {
    if (!isRecord(value)) return null;
    const { name, url, size, contenttype: contentType } = value;
    const location = fileUrl(url);
    if (typeof name !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,254}$/.test(name) ||
        !location || location.pathname.split("/").at(-1) !== name ||
        names.has(name) || urls.has(location.href)) return null;
    names.add(name);
    urls.add(location.href);
    const declaredSize = typeof size === "string" && /^\d+$/.test(size) ? Number(size) : size;
    if (declaredSize !== undefined && (!nonnegativeInt(declaredSize) || declaredSize === 0)) return null;
    const address = declaredSize === undefined ? { url: location.href } : { url: location.href, size: declaredSize };
    switch (contentType) {
      case "application/json":
        files.push({ ...address, format: "json" });
        break;
      case "image/png":
      case "image/jpeg":
        files.push({ ...address, format: contentType === "image/png" ? "png" : "jpeg" });
        break;
      default:
        return null;
    }
  }
  return files;
}

function parsePlacement(entry: Record<string, unknown>, order: number): LayerizePlacement | null {
  const { bounding_box: box, name, description } = entry;
  if (!isRecord(box) || !onlyKeys(box, ["absolute"]) ||
      (name !== undefined && (typeof name !== "string" || name.length > 256)) ||
      (description !== undefined && (typeof description !== "string" || description.length > 4000))) return null;
  const coords: unknown = box["absolute"];
  if (!Array.isArray(coords) || coords.length !== 4) return null;
  const [x, y, right, bottom] = coords as unknown[];
  if (!nonnegativeInt(x) || !nonnegativeInt(y) || !nonnegativeInt(right) || !nonnegativeInt(bottom) ||
      right <= x || bottom <= y) return null;
  return { order, x, y, width: right - x, height: bottom - y,
    ...(name !== undefined ? { name } : {}), ...(description !== undefined ? { description } : {}) };
}

/** Synthetic contract. A manifest record must match the listed file's URL exactly. */
function mapManifest(value: unknown, images: RasterTaskFile[]): {
  base: RasterTaskFile;
  layers: { file: RasterTaskFile; placement: LayerizePlacement }[];
} | null {
  if (!isRecord(value) || !onlyKeys(value, ["data"])) return null;
  const entries: unknown = value["data"];
  if (!Array.isArray(entries) || entries.length !== images.length) return null;
  const remaining = new Map(images.map((file) => [file.url, file]));
  const orders = new Set<number>();
  const layers: { file: RasterTaskFile; placement: LayerizePlacement }[] = [];
  let base: RasterTaskFile | undefined;
  for (const entry of entries as unknown[]) {
    if (!isRecord(entry) || !onlyKeys(entry, ["url", "z_index", "bounding_box", "name", "description"])) return null;
    const url = fileUrl(entry["url"]);
    const order = entry["z_index"];
    const file = url && remaining.get(url.href);
    if (!file || !nonnegativeInt(order) || order >= images.length || orders.has(order)) return null;
    orders.add(order);
    remaining.delete(file.url);
    if (order === 0) {
      if (!onlyKeys(entry, ["url", "z_index"])) return null;
      base = file;
    } else {
      const placement = parsePlacement(entry, order);
      if (!placement || file.format !== "png") return null;
      layers.push({ file, placement });
    }
  }
  return base ? { base, layers: layers.sort((a, b) => a.placement.order - b.placement.order) } : null;
}

async function download(
  binding: WiroLayerizeBinding, file: TaskFile, signal: AbortSignal, maxBytes: number,
): Promise<Uint8Array | null> {
  if (maxBytes <= 0 || (file.size !== undefined && file.size > maxBytes) || signal.aborted) return null;
  const bytes = await binding.downloadFile(file.url, signal, maxBytes);
  if (!(bytes instanceof Uint8Array) || bytes.byteLength === 0 || bytes.byteLength > maxBytes || signal.aborted) return null;
  return file.size === undefined || bytes.byteLength === file.size ? bytes : null;
}

async function readRaster(
  binding: WiroLayerizeBinding, file: RasterTaskFile, signal: AbortSignal, remainingBytes: number, layer: boolean,
): Promise<LayerizeFile | null> {
  const bytes = await download(binding, file, signal, Math.min(MAX_FILE_BYTES, remainingBytes));
  if (!bytes) return null;
  const info = await binding.inspectRaster(bytes);
  if (!info || !stillRaster(info) || info.format !== file.format || (layer && !info.hasAlpha) || signal.aborted) return null;
  return { bytes, format: file.format, width: info.width, height: info.height };
}

async function readResult(
  binding: WiroLayerizeBinding, outputs: unknown, maxOutputs: number, signal: AbortSignal,
): Promise<LayerizeResult | null> {
  const files = taskFiles(outputs, maxOutputs);
  if (!files) return null;
  const manifests = files.filter((file) => file.format === "json");
  const manifest = manifests[0];
  if (manifests.length !== 1 || !manifest) return null;
  const manifestBytes = await download(binding, manifest, signal, MAX_MANIFEST_BYTES);
  if (!manifestBytes) return null;
  const value: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(manifestBytes));
  const mapping = mapManifest(value, files.filter((file): file is RasterTaskFile => file.format !== "json"));
  if (!mapping) return null;

  const base = await readRaster(binding, mapping.base, signal, MAX_RESULT_BYTES, false);
  if (!base) return null;
  const canvas = { width: base.width, height: base.height };
  const layers: LayerizeResult["layers"] = [];
  let remainingBytes = MAX_RESULT_BYTES - base.bytes.byteLength;
  for (const { file, placement } of mapping.layers) {
    const { x, y, width, height } = placement;
    if (x + width > canvas.width || y + height > canvas.height) return null;
    const raster = await readRaster(binding, file, signal, remainingBytes, true);
    if (!raster || raster.width !== width || raster.height !== height) return null;
    remainingBytes -= raster.bytes.byteLength;
    layers.push({ file: raster, placement });
  }
  return { base, layers, canvas };
}

async function validSource(source: Uint8Array, binding: WiroLayerizeBinding): Promise<boolean> {
  const { maxBytes, minPixels, maxPixels, maxRatio } = LAYERIZE_SOURCE_LIMITS;
  if (!(source instanceof Uint8Array) || !source.byteLength || source.byteLength > maxBytes) return false;
  try {
    const info = await binding.inspectRaster(source);
    if (!info || !stillRaster(info) || info.format !== "png") return false;
    const { width, height } = info;
    const pixels = width * height;
    return pixels >= minPixels && pixels <= maxPixels && width <= height * maxRatio && height <= width * maxRatio;
  } catch {
    return false;
  }
}

/** Run one task and return portable bytes and placement. The host owns storage and deletion. */
export async function runWiroLayerize(request: LayerizeRequest, binding: WiroLayerizeBinding): Promise<LayerizeOutcome> {
  if (!isRecord(request)) return { ok: false, reason: "invalid_request" };
  const { source, maxOutputs = LAYERIZE_DEFAULT_OUTPUTS, prompt = "" } = request;
  if (!Number.isInteger(maxOutputs) || maxOutputs < LAYERIZE_MIN_OUTPUTS || maxOutputs > LAYERIZE_MAX_OUTPUTS ||
      typeof prompt !== "string") return { ok: false, reason: "invalid_request" };
  const trimmedPrompt = prompt.trim();
  if (trimmedPrompt.length > LAYERIZE_MAX_PROMPT_LENGTH) return { ok: false, reason: "invalid_request" };
  if (!(await validSource(source, binding))) return { ok: false, reason: "invalid_source" };

  const body = new FormData();
  body.append("inputImage", new Blob([new Uint8Array(source)], { type: "image/png" }), "source.png");
  body.append("maxLayers", String(maxOutputs));
  body.append("resolution", "1k");
  if (trimmedPrompt) body.append("prompt", trimmedPrompt);

  let task: TaskResult;
  try {
    task = await binding.runTask(SEEDREAM_LAYERIZE_MODEL.slice("wiro/".length), body);
  } catch {
    return { ok: false, reason: "provider_failed", error: "Wiro task submission or polling could not be confirmed" };
  }
  if (!task.ok) return { ...task, reason: "provider_failed" };

  try {
    const result = await readResult(binding, task.outputs, maxOutputs, AbortSignal.timeout(120_000));
    if (result) return { ok: true, predictionId: task.predictionId, result };
  } catch {
    // Keep provider URLs and decoder details out of the failure.
  }
  return { ok: false, reason: "invalid_output", predictionId: task.predictionId };
}
