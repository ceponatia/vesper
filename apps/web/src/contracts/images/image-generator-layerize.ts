import { z } from "zod";
import {
  LAYERIZE_DEFAULT_OUTPUTS,
  LAYERIZE_MAX_OUTPUTS,
  LAYERIZE_MAX_PROMPT_LENGTH,
  LAYERIZE_MIN_OUTPUTS,
} from "@vesper/image-system/layerize";

export { SEEDREAM_LAYERIZE_MODEL as IMAGE_GENERATOR_LAYERIZE_MODEL } from "@vesper/image-system/layerize";

const outputCount = z.number().int().min(LAYERIZE_MIN_OUTPUTS).max(LAYERIZE_MAX_OUTPUTS);
const imageId = z.string().min(1);
const dimension = z.number().int().positive();
const coordinate = z.number().int().nonnegative();

export const imageGeneratorLayerizeRequestSchema = z.strictObject({
  sourceImageId: imageId,
  prompt: z.string().trim().max(LAYERIZE_MAX_PROMPT_LENGTH).optional(),
  maxOutputs: outputCount.default(LAYERIZE_DEFAULT_OUTPUTS),
});
export type ImageGeneratorLayerizeRequest = z.input<typeof imageGeneratorLayerizeRequestSchema>;

export const imageGeneratorLayerizeManifestSchema = z.object({
  canvas: z.object({ width: dimension, height: dimension }),
  baseImageId: imageId,
  layers: z.array(z.object({
    imageId,
    order: dimension,
    x: coordinate,
    y: coordinate,
    width: dimension,
    height: dimension,
    name: z.string().optional(),
    description: z.string().optional(),
  })).min(1).max(LAYERIZE_MAX_OUTPUTS - 1),
}).refine(({ baseImageId, canvas, layers }) =>
  new Set([baseImageId, ...layers.map((layer) => layer.imageId)]).size === layers.length + 1 &&
  layers.every((layer, index) => layer.order === index + 1 &&
    layer.x + layer.width <= canvas.width && layer.y + layer.height <= canvas.height),
);
export type ImageGeneratorLayerizeManifest = z.infer<typeof imageGeneratorLayerizeManifestSchema>;

export const imageGeneratorLayerizeRunSchema = z.object({
  maxOutputs: outputCount,
  manifest: imageGeneratorLayerizeManifestSchema.nullable(),
}).refine(({ maxOutputs, manifest }) => manifest === null || manifest.layers.length < maxOutputs);
