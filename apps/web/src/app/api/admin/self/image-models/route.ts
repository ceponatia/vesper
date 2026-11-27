import type { NextRequest } from "next/server";
import { imageRegistrationRequestSchema } from "@/contracts/images/image-model-registration";
import { jsonError, jsonOk, readBody, withOwnerAdmin } from "@/server/api";
import { isWiroLayerizeAvailable } from "@/server/ai";
import {
  describeCatalogModel,
  loadImageCatalog,
  loadImageModelProfiles,
  profileWorkflowProblem,
  selectCatalogProfile,
} from "@/server/images";
import { inspectImageRegistration, saveImageRegistration } from "@/server/images/image-model-registration";

/** Owner-admin catalog. Inspection reads provider capabilities without rendering. */
export const GET = withOwnerAdmin(async (_user, req) => {
  const isImageGenerator = req.nextUrl.searchParams.get("surface") === "imageGenerator";
  const [models, profiles] = await Promise.all([
    loadImageCatalog(),
    loadImageModelProfiles(),
  ]);
  const byId = new Map(models.map((model) => [model.id, model]));
  const variants = profiles.flatMap((profile) => {
    const model = byId.get(profile.imageModelId);
    return profile.task === "variant" && model && !profileWorkflowProblem(model, profile) ? [{ model, profile }] : [];
  });
  const baselinePortraitModelId = selectCatalogProfile(variants, "variant", null)?.model.id;
  return jsonOk({
    models: models.map((model) => describeCatalogModel(model, profiles, baselinePortraitModelId)),
    profiles,
    ...(isImageGenerator ? { layerizeAvailable: isWiroLayerizeAvailable() } : {}),
  });
});

export const POST = withOwnerAdmin(async (_user, req: NextRequest) => {
  const body = await readBody(req, imageRegistrationRequestSchema);
  if (!body.ok) return body.response;
  const request = body.value;
  const checked = await inspectImageRegistration(request.provider, request.identifier);
  if (!checked.ok) return jsonError(checked.code, checked.message, checked.status);
  if (request.action === "inspect") return jsonOk({ candidate: checked.candidate });
  const saved = await saveImageRegistration(checked, request);
  return saved.ok ? jsonOk({ model: saved.model }, 201) : jsonError(saved.code, saved.message, saved.status);
});
