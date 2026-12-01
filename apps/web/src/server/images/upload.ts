import sharp from "sharp";
import { and, eq } from "drizzle-orm";
import { characters, db } from "../db";
import { logEvent } from "../events";
import { AVATAR_HEIGHT, AVATAR_WIDTH } from "@vesper/image-system/identity";
import { diag, type DiagnosticSink } from "@/contracts/diagnostics";
import { SCENE_POSE_UPLOAD_SOURCE, type ImageGeneratorUploadSource } from "@/contracts/images/image-generator-upload";
import { createImageAsset, failImage, saveImageBuffer, SHARP_DECODE_LIMITS } from "./asset-storage";
import { promoteVariant } from "./variants";

export interface UploadAvatarInput {
  characterId: string;
  userId: string;
  /** A `data:image/...;base64,...` URL produced by the crop dialog's canvas. */
  dataUrl: string;
  sink?: DiagnosticSink;
}

export type UploadAvatarResult = { ok: true; avatarImageId: string } | { ok: false; error: string };

/**
 * Decoded-size cap: legit cropped avatar JPEGs are <1 MB; 4 MB is generous
 * headroom while still rejecting decompression bombs before they materialize.
 * (The route-level data-URL string cap is lower still, set independently.)
 */
const MAX_DECODED_BYTES = 4 * 1024 * 1024;
/** Files imports use the same source-byte ceiling as direct Generator uploads. */
export const IMAGE_REFERENCE_MAX_SOURCE_BYTES = MAX_DECODED_BYTES;

/**
 * Raster formats sharp can safely rasterize without invoking a vector renderer.
 * Anything else (notably `image/svg+xml`, which reaches librsvg) is rejected at
 * decode so it never touches sharp.
 */
const ALLOWED_MIMES = new Set(["image/png", "image/jpeg", "image/webp", "image/avif"]);
const ALLOWED_SHARP_FORMATS = new Set(["png", "jpeg", "webp", "avif"]);

/**
 * User-supplied avatar (docs/images/pipelines/avatar-upload.md §The upload
 * route): decode the cropped data URL, re-fit it
 * to the canonical 3:4 portrait (defense in depth — the client already cropped,
 * but `cover` guarantees the stored dimensions and `rotate()` honors EXIF),
 * save through the normal row-before-file path, then promote to the character's
 * canonical avatar. No model runs, so this works in demo mode and offline.
 */
export async function uploadAvatar(input: UploadAvatarInput): Promise<UploadAvatarResult> {
  const decoded = decodeDataUrl(input.dataUrl);
  if (!decoded) {
    input.sink?.push(diag("warn", "images.upload.bad_data_url", "uploaded image was not a valid image data URL"));
    return { ok: false, error: "uploaded file is not a valid image" };
  }
  if (decoded.buffer.byteLength > MAX_DECODED_BYTES) {
    return { ok: false, error: "uploaded image is too large" };
  }

  // Ownership is checked by the route; this guards a deleted/renamed row mid-flight.
  const [character] = await db()
    .select({ id: characters.id })
    .from(characters)
    .where(and(eq(characters.id, input.characterId), eq(characters.ownerId, input.userId)))
    .limit(1);
  if (!character) return { ok: false, error: "character not found" };

  const asset = await createImageAsset({
    ownerId: input.userId,
    kind: "avatar",
    entityKind: "character",
    entityId: input.characterId,
    prompt: "Uploaded image",
    meta: { source: "upload", mime: decoded.mime },
  });

  const started = Date.now();
  let buffer: Buffer;
  try {
    buffer = await sharp(decoded.buffer, SHARP_DECODE_LIMITS)
      .rotate() // honor EXIF orientation before cropping
      .resize(AVATAR_WIDTH, AVATAR_HEIGHT, { fit: "cover", position: "centre" })
      .toBuffer();
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    await failImage(asset.id, message);
    input.sink?.push(diag("warn", "images.upload.decode_failed", message.slice(0, 300), { context: { imageId: asset.id } }));
    return { ok: false, error: "could not read that image — try a different file" };
  }

  const saved = await saveImageBuffer(asset.id, buffer, input.sink);
  void logEvent("image.avatar", {
    imageId: asset.id,
    characterId: input.characterId,
    status: saved?.status ?? "failed",
    source: "upload",
    durationMs: Date.now() - started,
  });
  if (saved?.status !== "ready") return { ok: false, error: "failed to save the uploaded image" };

  const promoted = await promoteVariant(input.characterId, asset.id, input.userId);
  if (!promoted.ok) return { ok: false, error: promoted.error ?? "failed to set the avatar" };
  return { ok: true, avatarImageId: asset.id };
}

export interface UploadImageGeneratorReferenceInput {
  userId: string;
  /** A `data:image/...;base64,...` URL read directly from the owner's local file. */
  dataUrl: string;
  /** Display/provenance only; MIME and decoding come from the validated data URL. */
  fileName?: string;
  sink?: DiagnosticSink;
}

export type UploadImageGeneratorReferenceResult = { ok: true; imageId: string } | { ok: false; error: string };

interface StoreReusableImageReferenceInput {
  userId: string;
  buffer: Buffer;
  fileName?: string;
  source: ImageGeneratorUploadSource;
  adminFilePath?: string;
  sink?: DiagnosticSink;
}

/**
 * The one storage path for reusable owner-private reference rasters. It validates
 * the decoded format, materializes EXIF orientation, preserves composition, and
 * then hands the raster to ordinary image storage. Callers differ only in where
 * the bytes came from; after this function they are the same `imageId` contract.
 */
async function storeReusableImageReference(
  input: StoreReusableImageReferenceInput,
): Promise<UploadImageGeneratorReferenceResult> {
  const prepared = await prepareReusableImageRaster(input.buffer, input.sink);
  if (!prepared.ok) return prepared;
  const { buffer, format } = prepared;

  const originalName = input.fileName?.trim().slice(0, 255);
  const sourceLabel = input.source === SCENE_POSE_UPLOAD_SOURCE
    ? "Uploaded scene pose"
    : input.source === "admin_files_import" ? "Imported Files reference" : "Uploaded Generator reference";
  const asset = await createImageAsset({
    ownerId: input.userId,
    kind: "generator_output",
    prompt: originalName ? `${sourceLabel} — ${originalName}` : sourceLabel,
    meta: {
      source: input.source,
      mime: format === "jpeg" ? "image/jpeg" : `image/${format}`,
      ...(originalName ? { originalName } : {}),
      ...(input.adminFilePath ? { adminFilePath: input.adminFilePath } : {}),
    },
  });

  const saved = await saveImageBuffer(asset.id, buffer, input.sink);
  if (saved?.status !== "ready") return { ok: false, error: "failed to save the uploaded image" };
  return { ok: true, imageId: asset.id };
}

/** Validate the actual raster format and apply its orientation without cropping. */
export async function prepareReusableImageRaster(
  buffer: Buffer,
  sink?: DiagnosticSink,
): Promise<{ ok: true; buffer: Buffer; format: string } | { ok: false; error: string }> {
  if (buffer.byteLength > IMAGE_REFERENCE_MAX_SOURCE_BYTES) return { ok: false, error: "uploaded image is too large" };
  try {
    const image = sharp(buffer, SHARP_DECODE_LIMITS);
    const { format } = await image.metadata();
    if (format === undefined || !ALLOWED_SHARP_FORMATS.has(format)) {
      return { ok: false, error: "uploaded file is not a valid supported image" };
    }
    return { ok: true, buffer: await image.rotate().toBuffer(), format };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    sink?.push(diag("warn", "images.reference_import.decode_failed", message.slice(0, 300)));
    return { ok: false, error: "could not read that image — try a different file" };
  }
}

/**
 * Store a local file for reuse as an Image Generator input.
 *
 * This deliberately converges on the Generator's existing image-id contract:
 * the run never carries a data URL and the renderer gets no special upload
 * branch. The asset is a hidden `generator_output` because that is the
 * Generator-owned, owner-only storage class; it has no entity/chat association
 * and is not tied to any run output record, so run deletion does not claim it.
 *
 * Composition is preserved. `rotate()` only materializes EXIF orientation;
 * there is no crop or resize before the ordinary storage path canonicalizes the
 * raster to WebP.
 */
export async function uploadImageGeneratorReference(
  input: UploadImageGeneratorReferenceInput,
): Promise<UploadImageGeneratorReferenceResult> {
  return storeReferenceUploadDataUrl(input, "generator_upload");
}

/** A chat pose is a shelf upload, never an output or a chat attachment. */
export function uploadScenePoseReference(input: UploadImageGeneratorReferenceInput): Promise<UploadImageGeneratorReferenceResult> {
  return storeReferenceUploadDataUrl(input, SCENE_POSE_UPLOAD_SOURCE);
}

async function storeReferenceUploadDataUrl(
  input: UploadImageGeneratorReferenceInput,
  source: "generator_upload" | typeof SCENE_POSE_UPLOAD_SOURCE,
): Promise<UploadImageGeneratorReferenceResult> {
  const decoded = decodeDataUrl(input.dataUrl);
  if (!decoded) {
    input.sink?.push(
      diag("warn", "images.generator_upload.bad_data_url", "Reference upload was not a valid supported image data URL"),
    );
    return { ok: false, error: "uploaded file is not a valid supported image" };
  }
  return storeReusableImageReference({
    userId: input.userId,
    buffer: decoded.buffer,
    source,
    ...(input.fileName ? { fileName: input.fileName } : {}),
    ...(input.sink ? { sink: input.sink } : {}),
  });
}

export interface ImportAdminFilesImageReferenceInput {
  userId: string;
  buffer: Buffer;
  fileName: string;
  adminFilePath: string;
  sink?: DiagnosticSink;
}

/**
 * Copy a Files raster into the reusable owner image registry. The original
 * Files path is provenance only: later rename/delete cannot invalidate the
 * returned image id or any Generator/Lab record that stores it.
 */
export async function importAdminFilesImageReference(
  input: ImportAdminFilesImageReferenceInput,
): Promise<UploadImageGeneratorReferenceResult> {
  return storeReusableImageReference({
    userId: input.userId,
    buffer: input.buffer,
    fileName: input.fileName,
    source: "admin_files_import",
    adminFilePath: input.adminFilePath,
    ...(input.sink ? { sink: input.sink } : {}),
  });
}

export interface UploadChatAttachmentInput {
  chatId: string;
  userId: string;
  /** A `data:image/...;base64,...` URL from the composer's file pick. */
  dataUrl: string;
  sink?: DiagnosticSink;
}

export type UploadChatAttachmentResult = { ok: true; imageId: string } | { ok: false; error: string };

/** Longest-side cap for stored chat attachments — plenty for a vision read + a transcript thumb. */
const CHAT_ATTACHMENT_MAX_DIM = 1280;

/**
 * Player-attached chat photo: decode with the same
 * bomb guards as the avatar upload, fit INSIDE a bounded box (aspect kept —
 * this is a photo to look at, not a portrait crop), honor EXIF, and save
 * through the normal row-before-file path as `kind: "chat_upload"`, chat-keyed.
 * `anchor_message_id` is stamped later, when the message that carries it sends.
 * No model runs here — the vision read happens at exchange time.
 */
export async function uploadChatAttachment(input: UploadChatAttachmentInput): Promise<UploadChatAttachmentResult> {
  const decoded = decodeDataUrl(input.dataUrl);
  if (!decoded) {
    input.sink?.push(diag("warn", "images.upload.bad_data_url", "attached image was not a valid image data URL"));
    return { ok: false, error: "attached file is not a valid image" };
  }
  if (decoded.buffer.byteLength > MAX_DECODED_BYTES) {
    return { ok: false, error: "attached image is too large" };
  }

  const asset = await createImageAsset({
    ownerId: input.userId,
    kind: "chat_upload",
    chatId: input.chatId,
    prompt: "Player-attached chat photo",
    meta: { source: "upload", mime: decoded.mime },
  });

  let buffer: Buffer;
  try {
    buffer = await sharp(decoded.buffer, SHARP_DECODE_LIMITS)
      .rotate() // honor EXIF orientation
      .resize(CHAT_ATTACHMENT_MAX_DIM, CHAT_ATTACHMENT_MAX_DIM, { fit: "inside", withoutEnlargement: true })
      .toBuffer();
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    await failImage(asset.id, message);
    input.sink?.push(diag("warn", "images.upload.decode_failed", message.slice(0, 300), { context: { imageId: asset.id } }));
    return { ok: false, error: "could not read that image — try a different file" };
  }

  const saved = await saveImageBuffer(asset.id, buffer, input.sink);
  if (saved?.status !== "ready") return { ok: false, error: "failed to save the attached image" };
  return { ok: true, imageId: asset.id };
}

interface DecodedImage {
  buffer: Buffer;
  mime: string;
}

/**
 * Parse a `data:<mime>;base64,<payload>` URL; null otherwise. The mime must be
 * on the raster allow-list (no SVG → no librsvg), and the decoded size is
 * estimated from the base64 length and rejected over the cap *before* the
 * buffer is materialized, so a bomb is never allocated. The post-decode
 * `byteLength` check on the caller is kept as defense in depth.
 */
export function decodeDataUrl(dataUrl: string): DecodedImage | null {
  const match = /^data:(image\/[a-z0-9.+-]+);base64,([a-z0-9+/=\s]+)$/i.exec(dataUrl.trim());
  const rawMime = match?.[1];
  const payload = match?.[2];
  if (!rawMime || !payload) return null;
  const mime = rawMime.toLowerCase();
  if (!ALLOWED_MIMES.has(mime)) return null;
  if (estimatedBase64Bytes(payload) > MAX_DECODED_BYTES) return null;
  try {
    const buffer = Buffer.from(payload, "base64");
    if (buffer.byteLength === 0) return null;
    return { buffer, mime };
  } catch {
    return null;
  }
}

/**
 * Decoded byte count of a base64 payload without allocating it: 3 bytes per
 * 4 chars, minus one per `=` pad. Whitespace is stripped first (the regex
 * permits it inside the payload).
 */
function estimatedBase64Bytes(payload: string): number {
  const compact = payload.replace(/\s+/g, "");
  const padding = compact.endsWith("==") ? 2 : compact.endsWith("=") ? 1 : 0;
  return Math.floor((compact.length * 3) / 4) - padding;
}
