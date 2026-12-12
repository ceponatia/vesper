import { z } from "zod";

export const ITEM_REFERENCE_UPLOAD_DATA_URL_MAX_CHARS = 3_000_000;
export const itemReferenceImageIdSchema = z.string().trim().min(1).max(128);

export const itemReferenceUploadRequestSchema = z.object({
  dataUrl: z.string().min(1).max(ITEM_REFERENCE_UPLOAD_DATA_URL_MAX_CHARS),
  expectedImageId: itemReferenceImageIdSchema.nullable(),
});

export const itemImageGenerateRequestSchema = z.object({
  expectedReferenceImageId: itemReferenceImageIdSchema.nullable().optional(),
});

export const itemReferencePublishRequestSchema = z.object({
  expectedReferenceImageId: itemReferenceImageIdSchema,
  expectedItemImageId: itemReferenceImageIdSchema.nullable(),
});
