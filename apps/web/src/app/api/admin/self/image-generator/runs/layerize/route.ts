import { imageGeneratorLayerizeRequestSchema } from "@/contracts/images/image-generator-layerize";
import { isWiroLayerizeAvailable } from "@/server/ai";
import {
  imageRenderRejection,
  jsonError,
  readBody,
  withOwnerAdmin,
} from "@/server/api";
import {
  createImageGeneratorLayerizeRun,
  ownedImageRow,
} from "@/server/images";
import { enqueueImageGeneratorRun } from "../enqueue";

export const POST = withOwnerAdmin(async (user, req) => {
  const body = await readBody(req, imageGeneratorLayerizeRequestSchema);
  if (!body.ok) return body.response;
  if (!isWiroLayerizeAvailable()) return jsonError("provider_unavailable", "Wiro Layerize is unavailable", 503);

  const source = await ownedImageRow(body.value.sourceImageId, user.id);
  if (!source || source.status !== "ready") {
    return jsonError("input_missing", "Choose an existing image you own.", 400);
  }

  const blocked = await imageRenderRejection(user, req, {
    outputKind: "generator_output",
    count: body.value.maxOutputs,
  });
  if (blocked) return blocked;

  const run = await createImageGeneratorLayerizeRun(user.id, body.value);
  return enqueueImageGeneratorRun(user, req, run);
});
