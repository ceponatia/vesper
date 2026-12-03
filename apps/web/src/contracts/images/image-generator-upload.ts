import { z } from "zod";

/** Source-byte ceiling shared by Generator direct uploads and Files imports. */
export const IMAGE_REFERENCE_MAX_SOURCE_BYTES = 4 * 1024 * 1024;
const DATA_URL_HEADER_CHARS = 64;
const GENERATOR_DATA_URL_MAX_CHARS =
  Math.ceil(IMAGE_REFERENCE_MAX_SOURCE_BYTES / 3) * 4 + DATA_URL_HEADER_CHARS;
/** Allow the base64 overhead plus the escaped filename and JSON wrapper. */
export const IMAGE_GENERATOR_MAX_UPLOAD_BODY_BYTES = GENERATOR_DATA_URL_MAX_CHARS + 2048;

/** Character Chat retains its existing, smaller pose-upload transport ceiling. */
export const SCENE_POSE_UPLOAD_DATA_URL_MAX_CHARS = 3_000_000;
export const SCENE_POSE_MAX_UPLOAD_BYTES =
  Math.floor((SCENE_POSE_UPLOAD_DATA_URL_MAX_CHARS - DATA_URL_HEADER_CHARS) / 4) * 3;

function referenceUploadSchema(maxDataUrlChars: number) {
  return z.object({
    dataUrl: z
      .string()
      .min(1)
      .max(maxDataUrlChars)
      .refine((value) => value.startsWith("data:image/"), "dataUrl must be an image data URL"),
    /** Display/provenance only. Never used to determine MIME or provider routing. */
    fileName: z.string().trim().min(1).max(255).optional(),
  });
}

export const imageGeneratorUploadRequestSchema = referenceUploadSchema(GENERATOR_DATA_URL_MAX_CHARS);
export const scenePoseUploadRequestSchema = referenceUploadSchema(SCENE_POSE_UPLOAD_DATA_URL_MAX_CHARS);
export type ImageGeneratorUploadRequest = z.infer<typeof imageGeneratorUploadRequestSchema>;

/**
 * The `meta.source` literals `storeReusableImageReference`
 * (`server/images/upload.ts`) writes on a `generator_output` row minted
 * OUTSIDE a run: a direct Generator upload, a Files import, or a chat pose. A run's
 * own output row never carries one of these values — this is the entire authorization
 * boundary between "the bench's own upload shelf" (issue #635) and "a render a
 * run produced", since both share the same `kind`.
 */
export const SCENE_POSE_UPLOAD_SOURCE = "scene_pose_upload";
export const imageGeneratorUploadSourceSchema = z.enum([
  "generator_upload", "admin_files_import", SCENE_POSE_UPLOAD_SOURCE,
]);
export type ImageGeneratorUploadSource = z.infer<typeof imageGeneratorUploadSourceSchema>;

/**
 * One reusable reference/control image on the Generator shelf, never a run's
 * own output. The uploads panel reads IDs and metadata only, not bytes. The owner reads the pixels through the ordinary
 * owner-scoped image file route, exactly like every other hidden Generator
 * asset.
 */
export const imageGeneratorUploadSchema = z.object({
  imageId: z.string().min(1),
  createdAt: z.string().min(1),
  bytes: z.number().int().nonnegative(),
  source: imageGeneratorUploadSourceSchema,
  /** Display only — absent when no file name was recorded for this upload. */
  originalName: z.string().min(1).max(255).optional(),
});
export type ImageGeneratorUpload = z.infer<typeof imageGeneratorUploadSchema>;
