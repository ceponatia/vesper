import { createHmac, randomBytes } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { z } from "zod";
import type { ImageModel } from "@vesper/image-system";
import { imageModelProviderInputProblem } from "@vesper/image-system/server";
import type { RegistryModelRequest, ReplicateImageResult } from "@vesper/image-system/server/replicate";

const API = "https://api.wiro.ai/v1";
const REQUEST_MS = 30_000;
const MAX_IMAGE_BYTES = 32 * 1024 * 1024;
const acknowledgement = z.object({ result: z.literal(true), errors: z.array(z.never()).length(0) });
const submitted = acknowledgement.extend({
  taskid: z.union([z.string(), z.number()]).transform(String).pipe(z.string().regex(/^\d+$/)),
  socketaccesstoken: z.string().min(1).max(1024),
});
const taskDetail = acknowledgement.extend({
  tasklist: z.array(z.object({
    id: z.union([z.string(), z.number()]).transform(String),
    status: z.string(),
    pexit: z.union([z.string(), z.number()]).transform(String).optional(),
    outputs: z.unknown().optional(),
  })).length(1),
});
const imageOutputs = z.array(z.object({
  url: z.string().url(),
  contenttype: z.enum(["image/jpeg", "image/png", "image/webp"]),
})).length(1);

export function hasWiro(): boolean {
  return Boolean(process.env.WIRO_API_KEY?.trim() && process.env.WIRO_SECRET?.trim());
}

export function isWiroLayerizeAvailable(): boolean {
  return process.env.WIRO_LAYERIZE_ENABLED === "true" && hasWiro();
}

/** Strip provider bodies and network exception details at the transport boundary. */
export async function wiroPost(
  path: string,
  body: Record<string, unknown> | FormData,
  signal = AbortSignal.timeout(REQUEST_MS),
): Promise<unknown> {
  const key = process.env.WIRO_API_KEY?.trim();
  const secret = process.env.WIRO_SECRET?.trim();
  if (!key || !secret) return null;

  const nonce = BigInt(`0x${randomBytes(6).toString("hex")}`).toString();
  const multipart = body instanceof FormData;
  try {
    const response = await fetch(`${API}${path}`, {
      method: "POST",
      redirect: "error",
      signal,
      headers: {
        "x-api-key": key,
        "x-nonce": nonce,
        "x-signature": createHmac("sha256", key).update(secret + nonce).digest("hex"),
        ...(multipart ? {} : { "content-type": "application/json" }),
      },
      body: multipart ? body : JSON.stringify(body),
    });
    if (!response.ok) {
      await response.body?.cancel();
      return null;
    }
    const payload: unknown = await response.json();
    return payload;
  } catch {
    return null;
  }
}

export async function deleteWiroTaskFiles(token: string): Promise<boolean> {
  return acknowledgement.safeParse(await wiroPost("/Task/InputOutputDelete", { tasktoken: token })).success;
}

/** A Vesper timeout can leave a task running at Wiro. Check before discarding its files. */
export async function isWiroTaskTerminal(token: string, taskId?: string): Promise<boolean> {
  const detail = taskDetail.safeParse(await wiroPost("/Task/Detail", { tasktoken: token }));
  const task = detail.success ? detail.data.tasklist[0] : undefined;
  return !!task && (taskId === undefined || task.id === taskId) &&
    (task.status === "task_postprocess_end" || task.status === "task_cancel");
}

/** Recover by reading an existing task. Never submits a generation. */
export async function recoverWiroTaskImage(taskId: string, token: string): Promise<
  { ok: true; image: Buffer } | { ok: false; permanent: boolean; error: string }
> {
  const result = taskDetail.safeParse(await wiroPost("/Task/Detail", { tasktoken: token }));
  const task = result.success ? result.data.tasklist[0] : undefined;
  if (!task || task.id !== taskId) return { ok: false, permanent: false, error: "Wiro did not confirm the original task" };
  if (task.status === "task_cancel" || (task.status === "task_postprocess_end" && task.pexit !== "0")) {
    return { ok: false, permanent: true, error: "The original Wiro task did not complete successfully" };
  }
  if (task.status !== "task_postprocess_end") return { ok: false, permanent: false, error: "The original Wiro task is still running" };
  const parsed = imageOutputs.safeParse(task.outputs);
  const output = parsed.success ? parsed.data[0] : undefined;
  const image = output && await downloadWiroOutput(output.url);
  return image ? { ok: true, image } : { ok: false, permanent: false, error: "The original Wiro image is not available to download" };
}

interface WiroRequestFields {
  model: ImageModel;
  prompt: string;
  referenceCount: number;
  controlInput?: Readonly<Record<string, unknown>>;
}

/** The preview uses counts only. Actual reference bytes travel in the task's multipart request. */
export function previewWiroInput({
  model, prompt, referenceCount, controlInput,
}: WiroRequestFields): Record<string, unknown> {
  const controls = Object.fromEntries(model.advancedCapabilities.providerInputs.flatMap(({ field, reserved, default: fallback }) => {
    const value = controlInput?.[field] ?? fallback;
    return !reserved && (typeof value === "string" || typeof value === "number" || typeof value === "boolean")
      ? [[field, value]]
      : [];
  }));
  return {
    ...controls,
    ...model.extraInput,
    prompt,
    ...(referenceCount > 0 ? { inputImage: Array.from({ length: referenceCount }, () => "<reference>") } : {}),
  };
}

export function wiroInputProblem(model: ImageModel, fields: Record<string, unknown>): string | null {
  return imageModelProviderInputProblem(model, fields);
}

export async function downloadWiroOutput(
  url: string,
  signal = AbortSignal.timeout(REQUEST_MS),
  maxBytes = MAX_IMAGE_BYTES,
): Promise<Buffer | null> {
  const target = URL.parse(url);
  if (!target) return null;
  if (
    target.protocol !== "https:" || target.username || target.password || target.port ||
    !/^cdn\d*\.wiro\.ai$/.test(target.hostname)
  ) return null;

  try {
    const response = await fetch(target, { redirect: "error", signal });
    if (!response.ok || !response.body || Number(response.headers.get("content-length")) > maxBytes) {
      await response.body?.cancel();
      return null;
    }
    const reader = response.body.getReader();
    const chunks: Uint8Array[] = [];
    let size = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > maxBytes) {
        await reader.cancel();
        return null;
      }
      chunks.push(value);
    }
    return size > 0 ? Buffer.concat(chunks, size) : null;
  } catch {
    return null;
  }
}

/** Submit once. The caller must durably record the token before polling can begin. */
export async function runWiroImageModel(
  model: ImageModel,
  request: RegistryModelRequest,
  recordTask: (token: string, taskId: string) => Promise<boolean>,
  privateTaskId = false,
): Promise<ReplicateImageResult> {
  const { prompt, controlInput } = request;
  const references = request.references ?? [];
  if (references.length > model.maxReferences || (request.controlReferences?.length ?? 0) > 0) {
    return { ok: false, error: "Wiro cannot accept these reference inputs", submission: "not_sent" };
  }

  const fields = previewWiroInput({ model, prompt, referenceCount: 0, ...(controlInput ? { controlInput } : {}) });
  const validationFields = references.length > 0
    ? { ...fields, inputImage: references.map(() => "<reference>") }
    : fields;
  const problem = wiroInputProblem(model, validationFields);
  if (problem) return { ok: false, error: problem, submission: "not_sent" };
  let body: Record<string, unknown> | FormData = fields;
  if (references.length > 0) {
    const form = new FormData();
    for (const [field, value] of Object.entries(fields)) form.append(field, String(value));
    for (const reference of references) {
      form.append("inputImage", new Blob([new Uint8Array(reference.bytes)], { type: reference.mediaType }), `reference.${reference.extension}`);
    }
    body = form;
  }
  const path = model.slug.slice("wiro/".length);
  const result = await runWiroTask(path, body, recordTask, request.timeoutMs);
  const provenance = result.predictionId ? { ...(!privateTaskId ? { predictionId: result.predictionId } : {}), sentReferenceCount: references.length } : {};
  if (!result.ok) return {
    ...provenance,
    ok: false,
    error: result.error,
    submission: result.predictionId ? "confirmed" : "unknown",
  };
  const outputs = imageOutputs.safeParse(result.outputs);
  const output = outputs.success ? outputs.data[0] : undefined;
  if (!output) return { ...provenance, ok: false, error: "Wiro did not return the requested single image", submission: "confirmed" };
  const image = await downloadWiroOutput(output.url);
  return image
    ? { ...provenance, ok: true, image, submission: "confirmed" }
    : { ...provenance, ok: false, error: "The Wiro output could not be downloaded", submission: "confirmed" };
}

type WiroTaskResult =
  | { ok: true; predictionId: string; outputs: unknown }
  | { ok: false; predictionId?: string; error: string; receiptUnacknowledged?: true };

/** Return only the receipt recognized by Wiro. Never retry a submit. */
export async function submitWiroTask(path: string, body: Record<string, unknown> | FormData) {
  const parsed = submitted.safeParse(await wiroPost(`/Run/${path}`, body));
  return parsed.success ? parsed.data : null;
}

/** Read the exact stored task, not any other task returned by the provider. */
export async function readWiroTask(taskId: string, token: string) {
  const detail = taskDetail.safeParse(await wiroPost("/Task/Detail", { tasktoken: token }));
  const task = detail.success ? detail.data.tasklist[0] : undefined;
  return task?.id === taskId ? task : null;
}

/** Layerize and single-image endpoints share task submission and receipt handling. */
export async function runWiroTask(
  path: string,
  body: Record<string, unknown> | FormData,
  recordTask: (token: string, taskId: string) => Promise<boolean>,
  timeoutMs = 5 * 60_000,
): Promise<WiroTaskResult> {
  const task = await submitWiroTask(path, body);
  if (!task) return { ok: false, error: "Wiro did not confirm task submission" };

  const { taskid: predictionId, socketaccesstoken } = task;
  if (!(await recordTask(socketaccesstoken, predictionId))) {
    return { predictionId, ok: false, receiptUnacknowledged: true, error: "Vesper could not record the Wiro task for cleanup" };
  }

  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const signal = AbortSignal.timeout(Math.min(REQUEST_MS, Math.max(1, deadline - Date.now())));
    const detail = taskDetail.safeParse(await wiroPost("/Task/Detail", { tasktoken: socketaccesstoken }, signal));
    const state = detail.success ? detail.data.tasklist[0] : undefined;
    if (state?.id === predictionId && state.status === "task_cancel") {
      return { predictionId, ok: false, error: "Wiro cancelled the task" };
    }
    if (state?.id === predictionId && state.status === "task_postprocess_end") {
      if (state.pexit !== "0") return { predictionId, ok: false, error: "Wiro did not complete the task successfully" };
      return { predictionId, ok: true, outputs: state.outputs };
    }
    await delay(Math.min(3_000, Math.max(0, deadline - Date.now())));
  }
  return { predictionId, ok: false, error: "Timed out waiting for the Wiro task" };
}
