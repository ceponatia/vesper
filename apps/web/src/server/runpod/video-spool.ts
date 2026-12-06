import { createHash } from "node:crypto";
import { GetObjectCommand, PutObjectCommand, S3Client } from "@aws-sdk/client-s3";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";
import { z } from "zod";
import { runpodMetrics } from "@/contracts/images/runpod";
import { RunpodError } from "./provider";

export const videoSpoolRetentionMs = 7 * 24 * 60 * 60_000;
export const maxVideoBytes = 64 * 1024 * 1024;
const maxReceiptBytes = 4096;
const maxSpoolBytes = maxVideoBytes + maxReceiptBytes + 4;
const objectType = "application/octet-stream";
const keyFor = (id: string) => `runpod-video-spool/v1/${z.uuid().parse(id)}.bin`;
const receipt = z.strictObject({
  jobId: z.uuid(),
  sha256: z.string().regex(/^[a-f0-9]{64}$/),
  metrics: runpodMetrics,
});

function config() {
  const bucket = process.env.VESPER_RUNPOD_SPOOL_BUCKET?.trim();
  const region = process.env.VESPER_RUNPOD_SPOOL_REGION?.trim();
  const accessKeyId = process.env.VESPER_RUNPOD_SPOOL_ACCESS_KEY?.trim();
  const secretAccessKey = process.env.VESPER_RUNPOD_SPOOL_SECRET_KEY?.trim();
  if (!bucket || !/^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/.test(bucket) ||
      !region || !/^[a-z]{2}(?:-[a-z]+)+-\d+$/.test(region) || !accessKeyId || !secretAccessKey) return null;
  return { bucket, region, credentials: { accessKeyId, secretAccessKey } };
}

export const videoSpoolConfigured = () => config() !== null;

function storage() {
  const settings = config();
  if (!settings) throw new RunpodError("spool_unconfigured", "Configure private video recovery storage before starting a render.", 409);
  return {
    bucket: settings.bucket,
    client: new S3Client({
      // No fallback credential chain or environment endpoint override.
      endpoint: `https://s3.${settings.region}.amazonaws.com`,
      region: settings.region, credentials: settings.credentials, maxAttempts: 1,
      requestChecksumCalculation: "WHEN_REQUIRED",
    }),
  };
}

export async function presignVideoSpool(id: string) {
  const { client, bucket } = storage();
  try {
    return await getSignedUrl(client, new PutObjectCommand({
      Bucket: bucket, Key: keyFor(id), ContentType: objectType, IfNoneMatch: "*",
    }), { expiresIn: 3600, signableHeaders: new Set(["content-type", "if-none-match"]) });
  } finally {
    client.destroy();
  }
}

export function decodeVideoSpool(buffer: Buffer, id: string) {
  if (buffer.length <= 4 || buffer.length > maxSpoolBytes) throw new Error("invalid spool size");
  const headerSize = buffer.readUInt32BE(0);
  if (headerSize <= 0 || headerSize > maxReceiptBytes || 4 + headerSize >= buffer.length) {
    throw new Error("invalid spool header size");
  }
  const parsed = receipt.parse(JSON.parse(buffer.toString("utf8", 4, 4 + headerSize)));
  const bytes = buffer.subarray(4 + headerSize);
  if (parsed.jobId !== id || bytes.length > maxVideoBytes || bytes.toString("ascii", 4, 8) !== "ftyp" ||
      createHash("sha256").update(bytes).digest("hex") !== parsed.sha256) {
    throw new Error("invalid spool identity");
  }
  return { bytes, metrics: parsed.metrics };
}

export async function readVideoSpool(id: string) {
  const { client, bucket } = storage();
  try {
    const { Body, ContentLength } = await client.send(new GetObjectCommand({
      Bucket: bucket, Key: keyFor(id),
    }), { abortSignal: AbortSignal.timeout(60_000) });
    if (!Body) throw new Error("missing spool body");
    const reader = Body.transformToWebStream().getReader();
    const chunks: Uint8Array[] = [];
    let seen = 0;
    try {
      if (ContentLength === undefined || ContentLength < 1 || ContentLength > maxSpoolBytes) {
        throw new Error("invalid spool size");
      }
      for (;;) {
        const part = await reader.read();
        if (part.done) break;
        const chunk: unknown = part.value;
        if (!(chunk instanceof Uint8Array)) throw new Error("invalid spool stream chunk");
        seen += chunk.byteLength;
        if (seen > ContentLength) throw new Error("spool size mismatch");
        chunks.push(chunk);
      }
      if (seen !== ContentLength) throw new Error("spool size mismatch");
    } finally {
      await reader.cancel().catch(() => undefined);
    }
    return decodeVideoSpool(Buffer.concat(chunks, seen), id);
  } catch (error) {
    if (error instanceof Error && error.name === "NoSuchKey") {
      throw new RunpodError("spool_pending", "No recoverable file is ready for this run yet.", 409);
    }
    throw new RunpodError("spool_unconfirmed", "Could not recover the staged file. Check video recovery storage before retrying.");
  } finally {
    client.destroy();
  }
}
