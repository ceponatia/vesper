import { createHmac, randomBytes } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { z } from "zod";
import type { ImageModel } from "@vesper/image-system";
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
export async function isWiroTaskTerminal(token: string): Promise<boolean> {
  const detail = taskDetail.safeParse(await wiroPost("/Task/Detail", { tasktoken: token }));
  const status = detail.success ? detail.data.tasklist[0]?.status : undefined;
  return status === "task_postprocess_end" || status === "task_cancel";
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
  if (model.slug !== "wiro/bytedance/seedream-5-5-uncensored-advanced") return null;
  const { width, height } = fields;
  if (typeof width !== "number" || typeof height !== "number") return "Seedream 5.5 requires width and height.";
  if (width * height < 921_600 || width * height > 4_624_220 || width / height < 1 / 16 || width / height > 16) {
    return "Seedream 5.5 requires 921,600 to 4,624,220 pixels and a width-to-height ratio from 1:16 to 16:1.";
  }
  return null;
}

async function downloadOutput(url: string, signal: AbortSignal): Promise<Buffer | null> {
  const target = new URL(url);
  if (
    target.protocol !== "https:" || target.username || target.password || target.port ||
    !/^cdn\d*\.wiro\.ai$/.test(target.hostname)
  ) return null;

  try {
    const response = await fetch(target, { redirect: "error", signal });
    if (!response.ok || !response.body || Number(response.headers.get("content-length")) > MAX_IMAGE_BYTES) {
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
      if (size > MAX_IMAGE_BYTES) {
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
  recordTask: (token: string) => Promise<boolean>,
): Promise<ReplicateImageResult> {
  const { prompt, controlInput } = request;
  const references = request.references ?? [];
  if (references.length > model.maxReferences || (request.controlReferences?.length ?? 0) > 0) {
    return { ok: false, error: "Wiro cannot accept these reference inputs" };
  }

  const fields = previewWiroInput({ model, prompt, referenceCount: 0, ...(controlInput ? { controlInput } : {}) });
  const problem = wiroInputProblem(model, fields);
  if (problem) return { ok: false, error: problem };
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
  const task = submitted.safeParse(await wiroPost(`/Run/${path}`, body));
  if (!task.success) return { ok: false, error: "Wiro did not confirm task submission" };

  const { taskid, socketaccesstoken } = task.data;
  const provenance = { predictionId: taskid, sentReferenceCount: references.length };
  if (!(await recordTask(socketaccesstoken))) {
    return { ...provenance, ok: false, error: "Vesper could not record the Wiro task for cleanup" };
  }

  const deadline = Date.now() + (request.timeoutMs ?? 5 * 60_000);
  while (Date.now() < deadline) {
    const signal = AbortSignal.timeout(Math.min(REQUEST_MS, Math.max(1, deadline - Date.now())));
    const detail = taskDetail.safeParse(await wiroPost("/Task/Detail", { tasktoken: socketaccesstoken }, signal));
    const state = detail.success ? detail.data.tasklist[0] : undefined;
    if (state?.id === taskid && state.status === "task_cancel") {
      return { ...provenance, ok: false, error: "Wiro cancelled the task" };
    }
    if (state?.id === taskid && state.status === "task_postprocess_end") {
      if (state.pexit !== "0") return { ...provenance, ok: false, error: "Wiro did not complete the task successfully" };
      const outputs = imageOutputs.safeParse(state.outputs);
      const output = outputs.success ? outputs.data[0] : undefined;
      if (!output) return { ...provenance, ok: false, error: "Wiro did not return the requested single image" };
      const image = await downloadOutput(output.url, AbortSignal.timeout(REQUEST_MS));
      return image
        ? { ...provenance, ok: true, image }
        : { ...provenance, ok: false, error: "The Wiro output could not be downloaded" };
    }
    await delay(Math.min(3_000, Math.max(0, deadline - Date.now())));
  }
  return { ...provenance, ok: false, error: "Timed out waiting for the Wiro task" };
}
