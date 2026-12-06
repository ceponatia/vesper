import { createHash } from "node:crypto";
import sharp from "sharp";
import { imageModelSchema } from "@vesper/image-system";
import { createImageSystem, type ImageProviderResult, type PinnedImageRequest } from "@vesper/image-system/server";
import { IMAGE_REFERENCE_MAX_SOURCE_BYTES } from "@/contracts/images/image-generator-upload";
import { runpodJob, runpodStatus, type RunpodKind, type RunpodStart } from "@/contracts/images/runpod";
import { parseOrNull } from "@/lib/parse";
import { AdminFilesError, getAdminFileDownload, uploadAdminFile } from "@/server/admin-files";
import { activeRunpod } from "./controller";
import { RunpodError, workerFetch, type Pod, type RunpodConfig } from "./provider";

const pngHead = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const maxOutputBytes = 64 * 1024 * 1024;
const imageRevision = "vesper-qwen2511-int8-v1";
const pilotModel = imageModelSchema.parse({
  id: "runpod-qwen-image-edit-2511-pilot",
  slug: "qwen/qwen-image-edit-2511",
  label: "Qwen Image Edit 2511 (Runpod pilot)",
  canGenerate: false, canEdit: true, referenceArity: "single",
  probedVersionId: imageRevision, forImageGenerator: false, forImageLab: false,
});

function resultPath(id: string, kind: RunpodKind) {
  return `runpod-${id}.${kind === "image" ? "png" : "mp4"}`;
}

async function bytesFrom(response: Response): Promise<Buffer> {
  const length = Number(response.headers.get("content-length"));
  if (!response.ok || !response.body || !Number.isSafeInteger(length) || length <= 0 || length > maxOutputBytes) {
    await response.body?.cancel().catch(() => undefined);
    throw new RunpodError("output_unavailable", "The worker output is missing or exceeds the pilot limit.", 409);
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let seen = 0;
  try {
    for (;;) {
      const part = await reader.read();
      if (part.done) break;
      seen += part.value.byteLength;
      if (seen > length) throw new RunpodError("output_invalid", "The worker returned an invalid output size.");
      chunks.push(part.value);
    }
  } finally {
    await reader.cancel().catch(() => undefined);
  }
  if (seen !== length) throw new RunpodError("output_invalid", "The worker returned an incomplete file.");
  return Buffer.concat(chunks, seen);
}

type WorkerResult = { config: RunpodConfig; pod: Pod; id: string };
async function settlePinnedWorkerImage({ payload }: PinnedImageRequest<WorkerResult>): Promise<ImageProviderResult> {
  const bytes = await bytesFrom(await workerFetch(payload.config, payload.pod, `/jobs/${payload.id}/output`, {}, 60_000));
  return {
    artifacts: bytes.subarray(0, 8).equals(pngHead) ? [{ kind: "image", bytes, mediaType: "image/png" }] : [],
    actual: { provider: "runpod", model: pilotModel.slug, revision: imageRevision },
    submission: "confirmed",
  };
}

const imageSystem = createImageSystem<never, never, WorkerResult>({
  providers: new Map(),
  // Settle an already accepted asynchronous image job. This binding never
  // schedules a render or starts a pod. The pilot cannot resolve in gameplay.
  pinnedProviders: new Map([["runpod", settlePinnedWorkerImage]]),
});

export async function submitRunpodJob(id: string, kind: RunpodKind, prompt: string, path: string) {
  const { active, status } = await activeRunpod();
  if (!active || status.phase !== "ready") throw new RunpodError("not_ready", "Wait for Ready before submitting another job.", 409);
  if (!status.session) throw new RunpodError("not_ready", "Stop the legacy worker and start a session-capable worker.", 409);
  if (status.session.profile !== kind) {
    throw new RunpodError("wrong_profile", "Start a session for the requested workflow before submitting.", 409);
  }
  const file = await getAdminFileDownload(path);
  let png: Buffer;
  try {
    if (!/\.(?:png|jpe?g|webp|avif)$/i.test(file.name) || file.size > IMAGE_REFERENCE_MAX_SOURCE_BYTES) {
      throw new RunpodError("reference_invalid", "Choose a PNG, JPEG, WebP, or AVIF from Files, up to 4 MiB.", 400);
    }
    try {
      // Strip metadata, and never forward the original uploaded container or filename.
      png = await sharp(await file.handle.readFile(), { limitInputPixels: 20_000_000 })
        .rotate().resize(1536, 1536, { fit: "inside", withoutEnlargement: true }).png().toBuffer();
    } catch {
      throw new RunpodError("reference_invalid", "That reference could not be decoded.", 400);
    }
  } finally {
    await file.handle.close().catch(() => undefined);
  }
  if (png.byteLength > 12 * 1024 * 1024) throw new RunpodError("reference_invalid", "The normalized image is too large.", 400);
  const response = await workerFetch(active.config, active.pod, "/jobs", {
    method: "POST",
    headers: { "content-type": "application/json", "x-job-id": id, "x-job-kind": kind },
    body: JSON.stringify({ prompt, image: png.toString("base64") }),
  }, 60_000);
  if (response.status === 409) throw new RunpodError("worker_busy", "Worker is busy or stopping.", 409);
  const job = response.ok ? parseOrNull(runpodJob, await response.json()) : null;
  if (!job || job.id !== id) throw new RunpodError("job_unconfirmed", "The job may have reached Runpod. Refresh status before submitting again.");
  return { job };
}

export async function changeRunpodIdleLimit(idleMinutes: RunpodStart["idleMinutes"]) {
  const { active, status } = await activeRunpod();
  if (!active || !status.session || !["ready", "busy", "starting"].includes(status.phase)) {
    throw new RunpodError("not_ready", "There is no editable Runpod session.", 409);
  }
  const response = await workerFetch(active.config, active.pod, "/session/idle", {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ idleMinutes }),
  });
  const updated = response.ok ? parseOrNull(runpodStatus, await response.json()) : null;
  if (!updated) throw new RunpodError("idle_unconfirmed", "Could not change the idle timer. Refresh the worker status.", 409);
  return updated;
}

export async function importRunpodJob(id: string, expectedWorker?: string) {
  const { active, status } = await activeRunpod();
  const job = status.job;
  if (!active || (expectedWorker && active.pod.name !== expectedWorker) || !job || job.id !== id || job.phase !== "output") {
    throw new RunpodError("output_unavailable", "This job has no pending output to import.", 409);
  }
  let bytes: Uint8Array;
  if (job.kind === "image") {
    const result = await imageSystem.runPinnedImage({
      provider: "runpod", model: pilotModel, versionId: imageRevision, operation: "edit", runId: id,
      payload: { ...active, id },
    });
    const output = result.artifacts[0];
    if (!result.ok || !output) throw new RunpodError("output_unavailable", "Could not retrieve the image. Try saving it again.");
    bytes = output.bytes;
  } else {
    bytes = await bytesFrom(await workerFetch(active.config, active.pod, `/jobs/${id}/output`, {}, 60_000));
    if (Buffer.from(bytes.subarray(4, 8)).toString("ascii") !== "ftyp") {
      throw new RunpodError("output_invalid", "The worker did not return an MP4.");
    }
  }
  const path = resultPath(id, job.kind);
  const stream = new ReadableStream<Uint8Array>({ start(out) { out.enqueue(bytes); out.close(); } });
  try {
    await uploadAdminFile("", path, stream);
  } catch (error) {
    if (!(error instanceof AdminFilesError) || error.code !== "already_exists") throw error;
    // A retry after a lost acknowledgement is safe only if the same bytes are durable.
    const existing = await getAdminFileDownload(path);
    const hash = (value: Uint8Array) => createHash("sha256").update(value).digest("hex");
    try {
      if (existing.size !== bytes.byteLength || hash(await existing.handle.readFile()) !== hash(bytes)) throw error;
    } finally {
      await existing.handle.close().catch(() => undefined);
    }
  }
  // The local copy remains downloadable even if the worker disappears after save.
  const confirmed = await workerFetch(active.config, active.pod, `/jobs/${id}/ack`, { method: "POST" })
    .then((response) => response.ok).catch(() => false);
  return { path, confirmed };
}
