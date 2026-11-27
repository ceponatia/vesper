import { eq } from "drizzle-orm";
import { imageModelSchema, type ImageModel } from "@vesper/image-system";
import {
  CIVITAI_FLUX2_KLEIN4B_SLUG,
  CIVITAI_QWEN_IMAGE_21_SLUG,
  imageModelProvider,
  pinnedImageModelVersion,
} from "@vesper/image-system/catalog";
import { IMAGE_GENERATOR_LAYERIZE_MODEL } from "@/contracts/images/image-generator-layerize";
import { unnamedModelDescription, wiroCatalog } from "@/contracts/images/image-model-catalog";
import {
  civitaiRegistrationChoices,
  type ImageRegistrationPreview,
  type ImageRegistrationProvider,
  type ImageRegistrationWorkflow,
} from "@/contracts/images/image-model-registration";
import { newId } from "@/lib/ids";
import { db, imageModels } from "../db";
import { hasReplicate, replicateClient } from "../ai/replicate-runtime";
import { hasWiro } from "../ai/wiro";
import { probeWiroCatalogEntry } from "../ai/wiro-models";
import { canRegisterCivitaiWorkflow, civitaiKleinWorkflow, CIVITAI_KLEIN_4B_VERSION_ID, hasCivitai } from "../ai/civitai-runtime";
import { CIVITAI_QWEN21_ASPECTS, CIVITAI_QWEN_IMAGE_21_VERSION_ID, civitaiQwen21Workflow } from "../ai/civitai-qwen21-runtime";
import { imageModelProbeFields } from "./identity-trial-model-versions";
import { benchWorkflowProblem, describeCatalogModel } from "./image-model-catalog";

type RegistrationFailure = { ok: false; code: string; message: string; status: 400 | 409 | 503 };
type CheckedModel = { ok: true; model: ImageModel };
type RegistrationCandidate = { ok: true; model: ImageModel; candidate: ImageRegistrationPreview };

function failure(code: string, message: string, status: RegistrationFailure["status"] = 400): RegistrationFailure {
  return { ok: false, code: `image_model.${code}`, message, status };
}

const duplicate = () => failure("duplicate", "This exact model is already in Image Models.", 409);
const notConfigured = (provider: string) => failure("provider_unavailable", `${provider} is not configured for image generation.`, 503);
const UNREVIEWED = "New model for the admin bench. Output, reference behavior and production suitability are unverified.";

async function isRegistered(slug: string): Promise<boolean> {
  if (wiroCatalog.some((entry) => entry.slug === slug)) return true;
  const [row] = await db().select({ id: imageModels.id }).from(imageModels).where(eq(imageModels.slug, slug)).limit(1);
  return row !== undefined;
}

async function checkReplicate(identifier: string): Promise<CheckedModel | RegistrationFailure> {
  // Reserve namespaces for the actual provider rather than try their IDs against Replicate.
  if (!/^[a-z0-9][a-z0-9_-]*\/[a-z0-9][a-z0-9_.-]*(?::[a-f0-9]{64})?$/i.test(identifier) ||
      imageModelProvider(identifier) !== "replicate" || /^(wiro|civitai|fal)\//i.test(identifier)) {
    return failure("invalid_identifier", "Use a Replicate owner/name, optionally followed by : and a 64-character version hash.");
  }
  const slug = identifier.toLowerCase();
  if (await isRegistered(slug)) return duplicate();
  if (!hasReplicate()) return notConfigured("Replicate");
  const result = await replicateClient().probeReplicateModel(slug);
  if (!result.ok) return failure("probe_failed", "Replicate could not confirm an image schema for that model or version.");
  const { probe } = result;
  if (!result.registrationDownloadOutput || (probe.outputFormat !== null &&
      !["jpg", "jpeg", "png", "webp", "avif"].includes(probe.outputFormat.toLowerCase()))) {
    return failure("unrunnable", "The published Replicate output does not match Vesper’s downloadable image format.");
  }
  if (!probe.isOfficial && !slug.includes(":") && !probe.versionId) {
    return failure("unrunnable", "This Replicate community model does not publish a runnable version.");
  }
  const storedSlug = probe.isOfficial || slug.includes(":") ? slug : `${slug}:${probe.versionId ?? ""}`;
  if (slug !== storedSlug && await isRegistered(storedSlug)) return duplicate();
  const model = imageModelSchema.parse({
    id: newId(), slug: storedSlug, label: probe.label, ...imageModelProbeFields(probe),
    operatorWarning: UNREVIEWED, forImageGenerator: true, forImageLab: false, sort: 100,
  });
  return { ok: true, model };
}

async function checkWiro(identifier: string): Promise<CheckedModel | RegistrationFailure> {
  const endpoint = identifier.toLowerCase().replace(/^wiro\//, "");
  const slug = `wiro/${endpoint}`;
  if (imageModelProvider(slug) !== "wiro") {
    return failure("invalid_identifier", "Use the Wiro model’s owner/project path. Wiro does not provide a revision to pin.");
  }
  if (slug === IMAGE_GENERATOR_LAYERIZE_MODEL) {
    return failure("unrunnable", "Layerize is a separate operation and cannot be registered as an image model.");
  }
  if (await isRegistered(slug)) return duplicate();
  if (!hasWiro()) return notConfigured("Wiro");
  const model = await probeWiroCatalogEntry({ slug, description: unnamedModelDescription(slug), registered: true });
  if (!model) {
    return failure("probe_failed", "Wiro did not confirm a compatible single-image endpoint and input schema.");
  }
  return { ok: true, model };
}

async function checkCivitai(identifier: string): Promise<CheckedModel | RegistrationFailure> {
  // Civitai model version metadata is not a runnable hosted workflow. Only
  // admit the exact lanes the current renderer can send with matching pins.
  const slug = identifier === "4b" ? CIVITAI_FLUX2_KLEIN4B_SLUG
    : identifier === CIVITAI_QWEN_IMAGE_21_VERSION_ID ? CIVITAI_QWEN_IMAGE_21_SLUG : identifier;
  if (slug !== CIVITAI_FLUX2_KLEIN4B_SLUG && slug !== CIVITAI_QWEN_IMAGE_21_SLUG) {
    return failure("unrunnable", "Vesper does not have an executable Civitai binding for that checkpoint.");
  }
  if (await isRegistered(slug)) return duplicate();
  if (!hasCivitai()) return notConfigured("Civitai");
  const klein = slug === CIVITAI_FLUX2_KLEIN4B_SLUG;
  const model = imageModelSchema.parse({
    id: newId(), slug, label: civitaiRegistrationChoices.find((choice) => choice.id === slug)?.label ?? unnamedModelDescription(slug),
    probedVersionId: klein ? CIVITAI_KLEIN_4B_VERSION_ID : CIVITAI_QWEN_IMAGE_21_VERSION_ID,
    canGenerate: true, canEdit: true,
    referenceField: "images", referenceTransport: "data_url", maxReferences: klein ? 2 : 10,
    supportedAspects: klein ? ["1:1", "2:3", "3:2"] : CIVITAI_QWEN21_ASPECTS,
    advancedCapabilities: { prompt: { field: "prompt", maxChars: klein ? 1000 : 10000 } },
    operatorWarning: UNREVIEWED, forImageGenerator: true, forImageLab: true, sort: 100,
  });
  const input = { prompt: "A blue square", aspect: "1:1" };
  const workflow = klein ? civitaiKleinWorkflow(model, input) : civitaiQwen21Workflow(model, input);
  if (!await canRegisterCivitaiWorkflow(workflow)) {
    return failure("probe_failed", "Civitai could not confirm its hosted image workflow for this account.");
  }
  return { ok: true, model };
}

export async function inspectImageRegistration(
  provider: ImageRegistrationProvider,
  identifier: string,
): Promise<RegistrationCandidate | RegistrationFailure> {
  const result = await (provider === "replicate" ? checkReplicate(identifier)
    : provider === "wiro" ? checkWiro(identifier) : checkCivitai(identifier));
  if (!result.ok) return result;
  const model = result.model;
  const workflows = (["generator", "pinnedLab"] as const).filter((workflow) => !benchWorkflowProblem(model, workflow));
  if (workflows.length === 0) {
    return failure("unrunnable", "No compatible bench workflow was found. This model may lack a usable image operation or a required version pin.");
  }
  return {
    ok: true, model,
    candidate: {
      slug: model.slug, label: model.label, versionId: pinnedImageModelVersion(model),
      canGenerate: model.canGenerate, canEdit: model.canEdit, workflows,
    },
  };
}

export async function saveImageRegistration(
  result: RegistrationCandidate,
  selection: { expectedSlug: string; expectedVersionId: string | null; label?: string; workflows: ImageRegistrationWorkflow[] },
) {
  const { candidate, model } = result;
  if (selection.expectedSlug !== candidate.slug || selection.expectedVersionId !== candidate.versionId) {
    return failure("probe_changed", "The model or version changed since inspection. Inspect it again before adding it.", 409);
  }
  if (new Set(selection.workflows).size !== selection.workflows.length ||
      selection.workflows.some((workflow) => !candidate.workflows.includes(workflow))) {
    return failure("workflow_unsupported", "One or more selected workflows cannot use this model.");
  }
  const row = {
    ...model,
    label: selection.label ?? model.label,
    forImageGenerator: selection.workflows.includes("generator"),
    forImageLab: selection.workflows.includes("pinnedLab"),
  };
  const [inserted] = await db().insert(imageModels).values(row)
    .onConflictDoNothing({ target: imageModels.slug }).returning({ id: imageModels.id });
  if (!inserted) return duplicate();
  return { ok: true as const, model: describeCatalogModel({
    ...row, description: row.label, enabled: true, unavailable: null,
  }, []) };
}
