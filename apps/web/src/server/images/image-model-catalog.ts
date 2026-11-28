import { imageModelSchema, type ImageModel, type ImageModelProfile, type ImageProfileTask, type ResolvedImageProfile } from "@vesper/image-system";
import { activeImagePromptBinding } from "@vesper/image-system/authoring";
import { baseImageModelSlug, imageModelProvider, imageProfileOffered, pinnedImageModelVersion, profileEligibility, referenceCapacity, validateImageProfileConfiguration, WIRO_SEEDREAM_55_MODELS } from "@vesper/image-system/catalog";
import { catalogDescription, isDefaultImageProfileSelection, isWiroProfileTask, wiroCatalog, wiroProfileSpecs, wiroProfileTasks, type WiroProfileTask, type ImageCatalogModel, type CatalogWorkflow } from "@/contracts/images/image-model-catalog";
import { REFERENCE_MODEL_SLUG } from "@/contracts/images/image-workflow-defaults";
import { intimateRoutePolicyFor } from "@/contracts/images/intimate-scene-lora";
import type { DiagnosticSink } from "@/contracts/diagnostics";
import { hasImageProviderForModel, hasWiro, loadWiroModels, wiroInputProblem } from "../ai";
import { previewWiroInput } from "../ai/wiro";
import type { WiroCatalogEntry } from "../ai/wiro-models";
import { resolveFaceRepairMethod } from "./face-repair";
import "./character-prompt-program"; // Registers the app’s reviewed prompt bindings.
import { loadImageModels } from "./models";

const reviewedWiroEndpoints: ReadonlySet<string> = new Set(WIRO_SEEDREAM_55_MODELS.map(({ slug }) => slug));

type CatalogEndpoint = Omit<ImageCatalogModel, "workflows">;

export function modelAvailabilityProblem(model: ImageModel & { enabled?: boolean; unavailable?: string | null }): string | null {
  if (model.enabled === false) return "Disabled in Image Models";
  const provider = imageModelProvider(model.slug);
  if (provider === "fal") return "Provider retired";
  if (model.unavailable) return model.unavailable;
  // Wiro readiness includes its signed schema. Other transports support the
  // application's synthetic mode without real provider credentials.
  if (provider !== "wiro" && process.env.AI_FAKE !== "1" && !hasImageProviderForModel(model)) return "Provider is not configured";
  return null;
}

function wiroTaskProblem(model: ImageModel & { enabled?: boolean; unavailable?: string | null }, task: WiroProfileTask): string | null {
  const unavailable = modelAvailabilityProblem(model);
  if (unavailable) return unavailable;
  if (!reviewedWiroEndpoints.has(model.slug)) return "Requires a reviewed Wiro endpoint";
  const { key, operation, promptStrategy, minimumReferences } = wiroProfileSpecs[task];
  if (operation === "generate" ? !model.canGenerate : !model.canEdit || referenceCapacity(model).max < minimumReferences) {
    return "Missing the operation or required references for this workflow";
  }
  if (model.advancedCapabilities.additionalImageInputs.some(({ binding }) => binding.required && binding.field !== model.referenceField)) {
    return "Requires a dedicated image control this workflow cannot supply";
  }
  if (wiroInputProblem(model, previewWiroInput({ model, prompt: "Preview", referenceCount: minimumReferences }))) {
    return "Requires inputs this workflow cannot supply";
  }
  // Place sends the existing authored place-sketch prompt, not a character pack.
  if (task !== "chat_place" && !activeImagePromptBinding({ modelSlug: model.slug, task, profileKey: key, promptStrategy })) {
    return "Requires an active prompt binding for this workflow";
  }
  if (task === "scene" && (!model.canGenerate ||
    wiroInputProblem(model, previewWiroInput({ model, prompt: "Preview", referenceCount: 0 })) ||
    !activeImagePromptBinding({ modelSlug: model.slug, task, profileKey: key, promptStrategy: "text_to_image_description" }))) {
    return "Requires a scene path without references as well as reference editing";
  }
  return null;
}

function wiroUnsupportedTaskProblem(task: Exclude<ImageProfileTask, WiroProfileTask>): string {
  switch (task) {
    case "text_repair":
    case "example_transform":
    case "image_set":
      return "No authored Vesper workflow uses this task";
  }
}

type SpecializedWorkflow = "faceRepair" | "identityTrial" | "versionSmoke" | "labBaseline" | "trialSetup";

function wiroSpecializedProblem(workflow: SpecializedWorkflow): string {
  switch (workflow) {
    case "identityTrial":
    case "trialSetup":
      return "Requires an immutable provider revision";
    case "faceRepair":
      return "Requires a reviewed face-repair method and two reference images";
    case "versionSmoke":
      return "Requires a Replicate candidate revision";
    case "labBaseline":
      return "Baseline needs original-task recovery for its saved production selection";
  }
}

export function referenceProfileProblem(choice: ResolvedImageProfile, bare: boolean): string | null {
  if (choice.profile.operation !== "edit" || referenceCapacity(choice.model).max < 1) return "Requires reference editing";
  if (bare && choice.model.slug !== REFERENCE_MODEL_SLUG && !intimateRoutePolicyFor(choice.model.slug)) {
    return "Not approved for unclothed reference views on this endpoint";
  }
  return null;
}

export function wiroProfileConfigurationProblem(
  model: ImageModel & { enabled?: boolean; unavailable?: string | null },
  profile: Pick<ImageModelProfile, "task" | "key" | "operation" | "promptStrategy" | "controlDefaults" | "providerOverrides" | "referencePolicy">,
): string | null {
  const unavailable = modelAvailabilityProblem(model);
  if (unavailable) return unavailable;
  if (!isWiroProfileTask(profile.task)) return wiroUnsupportedTaskProblem(profile.task);
  const spec = wiroProfileSpecs[profile.task];
  if (profile.key !== spec.key || profile.operation !== spec.operation || profile.promptStrategy !== spec.promptStrategy) {
    return "Use this Wiro workflow’s reviewed profile key, operation, and prompt strategy";
  }
  if (profile.task === "chat_look") {
    const { allowedRoles, requiredRoles, maxPerRole } = profile.referencePolicy;
    if (requiredRoles.some((role) => role !== "identity") ||
        (allowedRoles.length > 0 && !allowedRoles.includes("identity") && !requiredRoles.includes("identity")) ||
        maxPerRole?.identity === 0) return "Chat Look must be able to send the accepted portrait as an identity reference";
  }
  if (profile.task === "chat_place" && profile.referencePolicy.requiredRoles.length > 0) {
    return "Chat Place is a text-only establishing shot; it cannot require reference images";
  }
  return wiroTaskProblem(model, profile.task) ??
    (validateImageProfileConfiguration(profile, model).map(({ message }) => message).join("; ") || null);
}

export function profileWorkflowProblem(
  model: ImageModel & { enabled?: boolean; unavailable?: string | null },
  profile: ImageModelProfile,
  workflow?: SpecializedWorkflow,
): string | null {
  const offered = workflow === "versionSmoke" ? profileEligibility(profile, model) : imageProfileOffered(profile, model);
  // Trial rows and their consumers use the original eligibility tokens.
  if (workflow === "trialSetup" && !offered.ok) return offered.reason;
  const unavailable = modelAvailabilityProblem(model);
  if (unavailable) return unavailable;
  const wiro = imageModelProvider(model.slug) === "wiro";
  if (wiro) {
    if (workflow) return wiroSpecializedProblem(workflow);
    if (!profile.enabled) return "Profile disabled";
    const problem = wiroProfileConfigurationProblem(model, profile);
    if (problem) return problem;
  }
  if (!profile.enabled) return "Profile disabled";
  if (!offered.ok) return `Profile unavailable (${offered.reason.replaceAll("_", " ")})`;
  if (workflow === "identityTrial" && !pinnedImageModelVersion(model)) return "Requires an immutable provider revision";
  if (!workflow && !wiro && process.env.AI_FAKE !== "1") {
    const { task, key, operation } = profile;
    if (task === "portrait" || task === "variant" || task === "scene") {
      const expected = task === "scene" ? "edit" : wiroProfileSpecs[task].operation;
      if (operation !== expected) return `This workflow requires ${expected === "generate" ? "text-to-image generation" : "reference editing"}`;
      if (model.advancedCapabilities.additionalImageInputs.some(({ binding }) => binding.required && binding.field !== model.referenceField)) {
        return "Requires a dedicated image control this workflow cannot supply";
      }
      if (task !== "scene" && referenceCapacity(model).max < wiroProfileSpecs[task].minimumReferences) {
        return "Requires reference editing";
      }
      const binding = activeImagePromptBinding({
        modelSlug: baseImageModelSlug(model.slug), task, profileKey: key,
        ...(task === "scene" ? { promptStrategy: "instruction_edit" as const } : {}),
      });
      if (!binding) return "Requires an active prompt binding for this task profile";
    }
  }
  if (workflow === "labBaseline" && !model.forImageLab) return "Disabled for Image Lab";
  if (workflow === "faceRepair") {
    const generator = benchWorkflowProblem(model, "generator");
    if (generator) return generator;
    if (profile.operation !== "edit" || referenceCapacity(model).max < 2) return "Requires an edit with two references";
    const method = resolveFaceRepairMethod(model);
    if (!method.ok) return method.message;
  }
  return null;
}

export function benchWorkflowProblem(
  model: ImageModel & { enabled?: boolean; unavailable?: string | null },
  workflow: "generator" | "pinnedLab" | "labComparison",
  { deferGeneratorPin = false } = {},
): string | null {
  if (workflow === "pinnedLab" && imageModelProvider(model.slug) === "wiro" && model.enabled !== false) {
    return "Requires an immutable provider revision";
  }
  const unavailable = modelAvailabilityProblem(model);
  if (unavailable) return unavailable;
  if (workflow === "generator") {
    if (!model.forImageGenerator) return "Disabled for Image Generator";
    if (!model.canGenerate && !model.canEdit) return "No supported generation or edit operation";
    if (!deferGeneratorPin && imageModelProvider(model.slug) !== "wiro" && !pinnedImageModelVersion(model)) {
      return "Requires an immutable provider revision";
    }
    return null;
  }
  if (!model.forImageLab) return "Disabled for Image Lab";
  if (workflow === "pinnedLab" && !pinnedImageModelVersion(model)) return "Requires an immutable provider revision";
  if (!model.canEdit || referenceCapacity(model).max < 1) return "Requires reference editing";
  if (workflow === "pinnedLab") return null;
  if (imageModelProvider(model.slug) !== "wiro") return "Use a pinned experiment or a production baseline";
  const requiredControl = model.advancedCapabilities.providerInputs.some(
    ({ required, reserved, default: value }) => required && !reserved && value === undefined,
  );
  if (requiredControl) return "Requires controls this comparison cannot supply";
  return wiroInputProblem(model, previewWiroInput({ model, prompt: "Preview", referenceCount: 1 }));
}

/** The exact Wiro identities remain in the catalog even when signed Tool Detail is unavailable. */
export async function loadImageCatalog(sink?: DiagnosticSink, checkWiro = true): Promise<CatalogEndpoint[]> {
  const stored = await loadImageModels(sink);
  const sourceSlugs = new Set<string>(wiroCatalog.map(({ slug }) => slug));
  const entries: readonly WiroCatalogEntry[] = [
    ...wiroCatalog,
    ...stored.filter((model) => imageModelProvider(model.slug) === "wiro" && !sourceSlugs.has(model.slug))
      .map((model) => ({ slug: model.slug, description: catalogDescription(model), registered: true as const })),
  ];
  const wiro = checkWiro ? await loadWiroModels(entries) : [];
  const models: CatalogEndpoint[] = stored
    .filter((model) => imageModelProvider(model.slug) !== "wiro")
    .map((model) => ({ ...model, enabled: model.enabled ?? true, description: catalogDescription(model), unavailable: null }));

  for (const entry of entries) {
    const configured = stored.find(({ slug }) => slug === entry.slug);
    const detected = wiro.find(({ slug }) => slug === entry.slug);
    const model = detected ?? imageModelSchema.parse({
      id: entry.slug,
      slug: entry.slug,
      label: entry.description,
      canGenerate: false,
      canEdit: false,
      sort: 1000,
    });
    models.push({
      ...model,
      id: configured?.id ?? model.id,
      ...(detected && reviewedWiroEndpoints.has(entry.slug) ? {
        operatorWarning: "Wiro has no fixed model revision. Reference-edit quality can vary by endpoint.",
      } : {}),
      forPortrait: configured?.forPortrait ?? false,
      forVariant: configured?.forVariant ?? false,
      forScene: reviewedWiroEndpoints.has(entry.slug),
      description: entry.description,
      enabled: configured?.enabled ?? true,
      forImageGenerator: "registered" in entry ? configured?.forImageGenerator ?? false : true,
      forImageLab: "registered" in entry ? configured?.forImageLab ?? false : true,
      unavailable: detected ? null : hasWiro() ? "Provider schema unavailable" : "Wiro is not configured",
    });
  }
  return models;
}

export function findPinnedLabModel(models: readonly CatalogEndpoint[], slug: string): CatalogEndpoint | undefined {
  const exact = models.find((model) => model.slug === slug);
  if (exact || slug.includes(":") || imageModelProvider(slug) === "wiro") return exact;
  return models.find((model) => model.slug.split(":")[0] === slug);
}

export function describeCatalogModel(
  model: CatalogEndpoint,
  profiles: readonly ImageModelProfile[],
  baselinePortraitModelId?: string,
): ImageCatalogModel {
  const wiro = imageModelProvider(model.slug) === "wiro";
  const taskProblem = (
    task: ImageProfileTask,
    workflow?: SpecializedWorkflow,
    check?: (choice: ResolvedImageProfile) => string | null,
  ): string | null => {
    const unavailable = modelAvailabilityProblem(model);
    if (unavailable) return unavailable;
    if (wiro) {
      const problem = workflow ? wiroSpecializedProblem(workflow) :
        isWiroProfileTask(task) ? wiroTaskProblem(model, task) : wiroUnsupportedTaskProblem(task);
      if (problem) return problem;
    }
    const matching = profiles.filter((profile) => profile.imageModelId === model.id && profile.task === task);
    const issues = matching.map((profile) => profileWorkflowProblem(model, profile, workflow) ?? check?.({ model, profile }) ?? null);
    return issues.includes(null) ? null : issues[0] ?? "Requires a compatible enabled task profile";
  };
  const workflows: Record<CatalogWorkflow, string | null> = {
    generator: benchWorkflowProblem(model, "generator"),
    pinnedLab: benchWorkflowProblem(model, "pinnedLab"),
    labComparison: benchWorkflowProblem(model, "labComparison"),
    labPortraitBaseline: taskProblem("variant", "labBaseline") ??
      (model.id === baselinePortraitModelId ? null : "Uses the production variant default"),
    labSceneBaseline: taskProblem("scene", "labBaseline"),
    labFinishing: benchWorkflowProblem(model, "pinnedLab"),
    scene: taskProblem("scene"),
    portrait: taskProblem("portrait"),
    variant: taskProblem("variant"),
    referenceViews: taskProblem("variant", undefined, (choice) => referenceProfileProblem(choice, false)),
    bareReferenceViews: taskProblem("variant", undefined, (choice) => referenceProfileProblem(choice, true)),
    item: taskProblem("item"),
    location: taskProblem("location"),
    chatLook: taskProblem("chat_look"),
    chatPlace: taskProblem("chat_place"),
    faceRepair: taskProblem("variant", "faceRepair"),
    identityTrial: [taskProblem("variant", "identityTrial"), taskProblem("scene", "identityTrial")]
      .every((issue) => issue !== null) ? taskProblem("variant", "identityTrial") : null,
    versionSmoke: modelAvailabilityProblem(model) ??
      (imageModelProvider(model.slug) !== "replicate" ? "Requires a Replicate candidate revision" :
        profiles.some((profile) => profile.imageModelId === model.id && !profileWorkflowProblem(model, profile, "versionSmoke")) ? null : "Requires an enabled profile"),
  };
  const availableWiroProfileTasks = imageModelProvider(model.slug) === "wiro"
    ? wiroProfileTasks.filter((task) => !wiroTaskProblem(model, task))
    : undefined;
  return { ...model, workflows, ...(availableWiroProfileTasks ? { availableWiroProfileTasks } : {}) };
}

export function selectCatalogProfile(
  offered: readonly ResolvedImageProfile[],
  task: ImageProfileTask,
  stored: string | null | undefined,
): ResolvedImageProfile | null {
  if (isDefaultImageProfileSelection(task, stored)) {
    return offered.find(({ profile }) => profile.isDefault)
      ?? offered.find(({ model }) => imageModelProvider(model.slug) !== "wiro")
      ?? null;
  }
  const exactProfile = offered.find(({ profile }) => profile.id === stored);
  if (exactProfile) return exactProfile;
  const exact = offered.find(({ model }) => model.id === stored || model.slug === stored);
  if (!exact) return null;
  return offered.find(({ profile, model }) => profile.isDefault && model.id === exact.model.id) ?? exact;
}
