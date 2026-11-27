import { defineImageModel } from "../../composer";
import { promptFeature, outputFormatFeature } from "../../features";
import { WIRO_SEEDREAM_55_MODELS } from "../../provider";
import { SEEDREAM_FAMILY } from "./shared";

const MIN_PIXELS = 921_600;
const MAX_PIXELS = 4_624_220;
const MAX_SIDE_RATIO = 16;

/** Paired limits for custom dimensions. Each side can satisfy its own schema and still fail the pair. */
export function seedream55DimensionProblem(width: unknown, height: unknown): string | null {
  if (
    typeof width !== "number" || !Number.isInteger(width) || width <= 0 ||
    typeof height !== "number" || !Number.isInteger(height) || height <= 0
  ) return "Seedream 5.5 requires positive integer width and height.";

  const area = width * height;
  if (area < MIN_PIXELS || area > MAX_PIXELS || width > height * MAX_SIDE_RATIO || height > width * MAX_SIDE_RATIO) {
    return "Seedream 5.5 requires 921,600 to 4,624,220 pixels and a width-to-height ratio from 1:16 to 16:1.";
  }
  return null;
}

/** All four exact bindings share only the documented common features. */
export const seedream55 = defineImageModel({
  family: SEEDREAM_FAMILY,
  features: [promptFeature(), outputFormatFeature()],
  quirks: [{
    id: "seedream55AdvancedDimensions",
    validateProviderInput(model, { width, height }) {
      const binding = WIRO_SEEDREAM_55_MODELS.find(({ slug }) => slug === model.slug)?.binding;
      return binding === "advanced" ? seedream55DimensionProblem(width, height) : null;
    },
  }],
});
