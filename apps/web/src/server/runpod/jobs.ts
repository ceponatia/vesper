import { createHash } from "node:crypto";
import { imageModelSchema } from "@vesper/image-system";
import { createImageSystem, type ImageProviderResult, type PinnedImageRequest } from "@vesper/image-system/server";
import { runpodJob, runpodStatus, type RunpodKind, type RunpodStart } from "@/contracts/images/runpod";
import { videoRole, type VideoMediaDigests, type VideoSettings } from "@/contracts/images/video-lab";
import { parseOrNull } from "@/lib/parse";
import { AdminFilesError, getAdminFileDownload, uploadAdminFile } from "@/server/admin-files";
import { activeRunpod } from "./controller";
import { RunpodError, workerFetch, type Pod, type RunpodConfig } from "./provider";
import { maxNormalizedReferenceBytes, readRunpodFile, readVideoSource } from "./references";
import { discardRefusedVideoRun, publishVideoRun, reserveVideoRun, videoPath, videoReceiptMatches, videoRunForOperator, videoRunForWorker } from "./video-history";

import { maxVideoBytes, presignVideoSpool, readVideoSpool } from "./video-spool";

const pngHead = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const maxOutputBytes = maxVideoBytes;
const imageRevision = "vesper-qwen2511-int8-v1";
const pilotModel = imageModelSchema.parse({
  id: "runpod-qwen-image-edit-2511-pilot",
  slug: "qwen/qwen-image-edit-2511",
  label: "Qwen Image Edit 2511 (Runpod pilot)",
  canGenerate: false, canEdit: true, referenceArity: "single",
  probedVersionId: imageRevision, forImageGenerator: false, forImageLab: false,
});

function resultPath(id: string, kind: RunpodKind) {
  return kind === "video" ? videoPath(id) : `runpod-${id}.png`;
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

async function readyWorker(kind: RunpodKind) {
  const { active, status } = await activeRunpod();
  if (!active || status.phase !== "ready") throw new RunpodError("not_ready", "Wait for Ready before submitting another job.", 409);
  if (!status.session) throw new RunpodError("not_ready", "Stop the legacy worker and start a session-capable worker.", 409);
  if (status.session.profile !== kind) {
    throw new RunpodError("wrong_profile", "Start a session for the requested workflow before submitting.", 409);
  }
  return { active, status };
}

async function dispatch(active: { config: RunpodConfig; pod: Pod }, id: string, kind: RunpodKind, payload: unknown) {
  const response = await workerFetch(active.config, active.pod, "/jobs", {
    method: "POST",
    headers: { "content-type": "application/json", "x-job-id": id, "x-job-kind": kind },
    body: JSON.stringify(payload),
  }, 60_000);
  if (response.status === 409) throw new RunpodError("worker_busy", "Worker is busy or stopping.", 409);
  if (response.status === 400) throw new RunpodError("worker_bad_job", "The worker rejected these settings before rendering.", 409);
  const job = response.status === 202 ? parseOrNull(runpodJob, await response.json()) : null;
  if (!job || job.id !== id || job.kind !== kind) {
    throw new RunpodError("job_unconfirmed", "The job may have reached Runpod. Refresh status before submitting again.");
  }
  return { job };
}

export async function submitRunpodJob(id: string, kind: RunpodKind, prompt: string, path: string) {
  const { active } = await readyWorker(kind);
  const png = await readRunpodFile(path);
  return dispatch(active, id, kind, { prompt, image: png.toString("base64") });
}

export async function submitVideoLabJob(id: string, ownerId: string, settings: VideoSettings) {
  const { active, status } = await readyWorker("video");
  if (!status.acceptsVideoSpool || !status.videoRecipes?.includes(settings.recipe)) {
    throw new RunpodError("recipe_unavailable", "This worker does not support that recipe. Use a matching Video Lab worker build.", 409);
  }
  const { prompt, media, ...parameters } = settings;
  const mediaDigests: VideoMediaDigests = {};
  const images: Partial<Record<(typeof videoRole.options)[number], string>> = {};
  let bytes = 0;
  for (const role of videoRole.options) {
    const source = media[role];
    if (!source) continue;
    const png = await readVideoSource(source, ownerId);
    bytes += png.byteLength;
    if (bytes > maxNormalizedReferenceBytes) {
      throw new RunpodError("reference_invalid", "The normalized frames are too large together. Choose smaller images.", 400);
    }
    mediaDigests[role] = createHash("sha256").update(png).digest("hex");
    images[role] = png.toString("base64");
  }

  const spoolPut = await presignVideoSpool(id);
  // Commit the references before sending the request: completion may beat a
  // lost submission response, and an identical job id may never render twice.
  await reserveVideoRun(id, ownerId, active.pod.name, settings, mediaDigests);
  try {
    return await dispatch(active, id, "video", { prompt, video: { ...parameters, media: images, spoolPut } });
  } catch (error) {
    if (error instanceof RunpodError && ["worker_busy", "worker_bad_job"].includes(error.code)) {
      await discardRefusedVideoRun(id, active.pod.name).catch(() => undefined);
    }
    throw error;
  }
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
  const videoRun = job.kind === "video" ? await videoRunForWorker(id, active.pod.name) : undefined;
  if (videoRun && (!job.metrics || !videoReceiptMatches(videoRun.settings, job.metrics))) {
    throw new RunpodError("output_invalid", "The worker returned a video that does not match the submitted settings.");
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
  await saveOutput(path, bytes);
  if (videoRun && job.metrics) await publishVideoRun(id, active.pod.name, job.metrics);
  // Retain the recovery object until its own lifecycle expires. Worker ACK
  // releases only ephemeral bytes and never grants permission to touch S3.
  const confirmed = await workerFetch(active.config, active.pod, `/jobs/${id}/ack`, { method: "POST" })
    .then((response) => response.ok).catch(() => false);
  return { path, confirmed };
}

export async function recoverVideoLabJob(ownerId: string, id: string) {
  const row = await videoRunForOperator(id, ownerId);
  if (!row) throw new RunpodError("not_found", "Video run not found.", 404);
  const path = videoPath(id);
  if (!row.savedAt) {
    const spool = await readVideoSpool(id);
    if (!videoReceiptMatches(row.settings, spool.metrics)) {
      throw new RunpodError("output_invalid", "The recovery file does not match the submitted settings.");
    }
    await saveOutput(path, spool.bytes);
    await publishVideoRun(id, row.workerName, spool.metrics);
  }
  return { path };
}

async function saveOutput(path: string, bytes: Uint8Array) {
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
}
