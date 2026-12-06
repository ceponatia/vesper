import { constants } from "node:fs";
import { open, type FileHandle } from "node:fs/promises";
import sharp from "sharp";
import { IMAGE_REFERENCE_MAX_SOURCE_BYTES } from "@/contracts/images/image-generator-upload";
import type { VideoSource } from "@/contracts/images/video-lab";
import { getAdminFileDownload } from "@/server/admin-files";
import { isOwnedImageSourceKind, ownedImageRow } from "@/server/images/owned-image-reads";
import { absoluteImagePath } from "@/server/images/paths";
import { RunpodError } from "./provider";

export const maxNormalizedReferenceBytes = 12 * 1024 * 1024;
const ownedMaxBytes = 24 * 1024 * 1024;

function invalid(message: string) {
  return new RunpodError("reference_invalid", message, 400);
}

async function normalizedPng(handle: FileHandle, limit: number) {
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size < 1 || stat.size > limit) {
      throw invalid("That reference file is missing or too large.");
    }
    // The descriptor is held throughout, and the single bounded read cannot
    // allocate more if a concurrent write grows the file after stat.
    const contents = Buffer.alloc(stat.size + 1);
    let offset = 0;
    while (offset < contents.length) {
      const { bytesRead } = await handle.read(contents, offset, contents.length - offset, offset);
      if (bytesRead === 0) break;
      offset += bytesRead;
    }
    if (offset !== stat.size) throw invalid("That reference changed while it was being read.");
    // Strip EXIF/ICC, and send only a bounded PNG, never the original container.
    const png = await sharp(contents.subarray(0, offset), { limitInputPixels: 20_000_000 })
      .rotate().resize(1536, 1536, { fit: "inside", withoutEnlargement: true }).png().toBuffer();
    if (png.byteLength > maxNormalizedReferenceBytes) throw invalid("The normalized image is too large.");
    return png;
  } catch (error) {
    if (error instanceof RunpodError) throw error;
    throw invalid("That reference could not be decoded.");
  } finally {
    await handle.close().catch(() => undefined);
  }
}

export async function readRunpodFile(path: string) {
  const file = await getAdminFileDownload(path);
  if (!/\.(?:png|jpe?g|webp|avif)$/i.test(file.name) || file.size > IMAGE_REFERENCE_MAX_SOURCE_BYTES) {
    await file.handle.close().catch(() => undefined);
    throw invalid("Choose a PNG, JPEG, WebP, or AVIF from Files, up to 4 MiB.");
  }
  return normalizedPng(file.handle, IMAGE_REFERENCE_MAX_SOURCE_BYTES);
}

export async function readVideoSource(source: VideoSource, ownerId: string) {
  if (source.kind === "file") return readRunpodFile(source.path);
  const row = await ownedImageRow(source.id, ownerId);
  if (!row || row.status !== "ready" || !isOwnedImageSourceKind(row.kind)) {
    throw invalid("That reference is no longer available. Choose a ready image you own.");
  }
  let handle: FileHandle;
  try {
    handle = await open(absoluteImagePath(row), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch {
    throw invalid("That reference is no longer available.");
  }
  return normalizedPng(handle, ownedMaxBytes);
}
