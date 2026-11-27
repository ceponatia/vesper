import { eq } from "drizzle-orm";
import type { z } from "zod";
import type { ResolvedImageProfile } from "@vesper/image-system";
import { imageModelProvider, referenceCapacity } from "@vesper/image-system/catalog";
import type { DiagnosticSink } from "@/contracts/diagnostics";
import {
  INITIAL_REFERENCE_PROFILE,
  REFERENCE_MODEL_SLUG,
  SHARED_REFERENCE_DEFAULT,
  referenceDefaultSlot,
  referenceDefaultSlots,
  workflowDefaultTasks,
  type imageWorkflowDefaultUpdateSchema,
} from "@/contracts/images/image-workflow-defaults";
import { catalogDescription } from "@/contracts/images/image-model-catalog";
import { intimateRoutePolicyFor } from "@/contracts/images/intimate-scene-lora";
import type { ReferenceView } from "@/contracts/images/reference-views";
import { db, imageModelProfiles, imageReferenceViewDefaults } from "../db";
import { loadImageCatalog, profileWorkflowProblem, selectCatalogProfile } from "./image-model-catalog";
import { loadImageModelProfiles, resolveImageProfileForTask } from "./model-profiles";
import { resolveIntimateRoute } from "./nsfw-lora";

type Update = z.infer<typeof imageWorkflowDefaultUpdateSchema>;
type Key = Update["key"];

export async function loadReferenceOverrides(): Promise<ReadonlyMap<string, string | null>> {
  const rows = await db().select().from(imageReferenceViewDefaults);
  return new Map(rows.map(({ key, profileId }) => [key, profileId]));
}

export function sharedReferenceSelection(overrides: ReadonlyMap<string, string | null>): string | null {
  return overrides.has(SHARED_REFERENCE_DEFAULT) ? overrides.get(SHARED_REFERENCE_DEFAULT) ?? null : INITIAL_REFERENCE_PROFILE;
}

export function configuredReferenceProfile(view: ReferenceView, overrides: ReadonlyMap<string, string | null>): string | null {
  return overrides.get(referenceDefaultSlot(view)) ?? sharedReferenceSelection(overrides);
}

function referenceProfileProblem(choice: ResolvedImageProfile, bare: boolean): string | null {
  if (choice.profile.operation !== "edit" || referenceCapacity(choice.model).max < 1) return "Requires reference editing";
  if (bare && choice.model.slug !== REFERENCE_MODEL_SLUG && !intimateRoutePolicyFor(choice.model.slug)) {
    return "Not approved for unclothed reference views on this endpoint";
  }
  return null;
}

export async function resolveReferenceViewDefault(
  view: ReferenceView,
  sink?: DiagnosticSink,
  overrides?: ReadonlyMap<string, string | null>,
) {
  const selections = overrides ?? await loadReferenceOverrides();
  const id = configuredReferenceProfile(view, selections);
  const picked = await resolveImageProfileForTask("variant", id, sink);
  const problem = !picked || (id !== null && picked.profile.id !== id)
    ? "The reference-view default is unavailable. Check Settings → Image Models → Defaults."
    : id !== null ? referenceProfileProblem(picked, view.wardrobe === "bare") : null;
  if (!picked || problem) return { profile: null, bareRoute: null, problem };
  const bareRoute = view.wardrobe === "bare"
    ? await resolveIntimateRoute(picked, sink, { referenceView: true })
    : null;
  return { profile: bareRoute?.ok ? bareRoute.profile : picked, bareRoute, problem: null };
}

function ordinaryTask(key: Key) {
  return workflowDefaultTasks.find((task) => task === key);
}

async function catalogDefaults() {
  const [models, profiles, overrides] = await Promise.all([
    loadImageCatalog(), loadImageModelProfiles(), loadReferenceOverrides(),
  ]);
  const byId = new Map(models.map((model) => [model.id, model]));
  return { profiles, byId, overrides };
}

function choices(state: Awaited<ReturnType<typeof catalogDefaults>>, key: Key) {
  const task = ordinaryTask(key) ?? "variant";
  const bare = key === SHARED_REFERENCE_DEFAULT || key.endsWith(":bare");
  return state.profiles.flatMap((profile) => {
    const model = state.byId.get(profile.imageModelId);
    if (!model || profile.task !== task || profileWorkflowProblem(model, profile)) return [];
    const choice = { model, profile };
    return ordinaryTask(key) || !referenceProfileProblem(choice, bare) ? [choice] : [];
  });
}

function describeChoice(choice: ResolvedImageProfile): string {
  const name = catalogDescription(choice.model);
  const model = imageModelProvider(choice.model.slug) === "wiro" ? `${name} (Wiro)` : name;
  return choice.profile.label === name ? model : `${model} · ${choice.profile.label}`;
}

export async function readImageWorkflowDefaults() {
  const state = await catalogDefaults();
  const sharedSelection = sharedReferenceSelection(state.overrides);
  const variantChoices = choices(state, "variant");
  const variantDefault = state.profiles.find((profile) => profile.task === "variant" && profile.isDefault && profile.enabled);
  const inheritedVariant = variantDefault
    ? variantChoices.find(({ profile }) => profile.id === variantDefault.id)
    : selectCatalogProfile(variantChoices, "variant", null);
  const requiresInheritedBare = sharedSelection === null &&
    referenceDefaultSlots.some((key) => key.endsWith(":bare") && !state.overrides.get(key));
  const inheritedBare = requiresInheritedBare && inheritedVariant
    ? await resolveIntimateRoute(inheritedVariant, undefined, { referenceView: true })
    : null;
  return {
    defaults: [...workflowDefaultTasks, SHARED_REFERENCE_DEFAULT, ...referenceDefaultSlots].map((key) => {
      const allowed = choices(state, key);
      const task = ordinaryTask(key);
      const selection = task
        ? state.profiles.find((profile) => profile.task === task && profile.isDefault && profile.enabled)?.id ??
          (task === "scene" ? state.profiles.find((profile) =>
            profile.task === task && profile.isDefault &&
            imageModelProvider(state.byId.get(profile.imageModelId)?.slug ?? "") === "wiro")?.id : undefined) ?? null
        : key === SHARED_REFERENCE_DEFAULT ? sharedSelection : state.overrides.get(key) ?? null;
      const effectiveId = selection ?? (task ? null : sharedSelection);
      const effective = effectiveId
        ? allowed.find(({ profile }) => profile.id === effectiveId)
        : task ? selectCatalogProfile(allowed, task, null)
          : key.endsWith(":bare") ? inheritedBare?.ok ? inheritedBare.profile : null
            : inheritedVariant;
      const storedProfile = state.profiles.find(({ id }) => id === effectiveId);
      const storedModel = storedProfile && state.byId.get(storedProfile.imageModelId);
      const problem = effective ? null : !effectiveId && key.endsWith(":bare") && inheritedBare?.ok === false
        ? inheritedBare.message
        : storedProfile && storedModel
        ? profileWorkflowProblem(storedModel, storedProfile) ?? (task ? null : referenceProfileProblem({ profile: storedProfile, model: storedModel }, key === SHARED_REFERENCE_DEFAULT || key.endsWith(":bare"))) ?? "Saved profile is not eligible for this workflow"
        : effectiveId ? "Saved profile is missing or unavailable" : "No eligible default is available";
      return {
        key, selection,
        effectiveLabel: effective ? describeChoice(effective) : storedProfile && storedModel
          ? describeChoice({ profile: storedProfile, model: storedModel })
          : effectiveId === INITIAL_REFERENCE_PROFILE ? "Seedream 5.5 Uncensored Advanced (Wiro)" : null,
        problem,
        options: allowed.map((choice) => ({ id: choice.profile.id, label: describeChoice(choice) })),
      };
    }),
  };
}

export async function writeImageWorkflowDefault({ key, profileId }: Update): Promise<string | null> {
  const state = await catalogDefaults();
  const task = ordinaryTask(key);
  if (task && profileId === null) return "Select an eligible profile for this workflow.";
  if (profileId !== null && !choices(state, key).some(({ profile }) => profile.id === profileId)) {
    return "Choose a globally enabled, compatible profile for this workflow.";
  }

  if (task) {
    // Keep a single source of truth. The partial unique index also prevents
    // concurrent conflicting writers from committing competing defaults.
    await db().transaction(async (tx) => {
      await tx.update(imageModelProfiles).set({ isDefault: false }).where(eq(imageModelProfiles.task, task));
      if (profileId !== null) {
        await tx.update(imageModelProfiles).set({ isDefault: true }).where(eq(imageModelProfiles.id, profileId));
      }
    });
  } else {
    await db().insert(imageReferenceViewDefaults).values({ key, profileId })
      .onConflictDoUpdate({ target: imageReferenceViewDefaults.key, set: { profileId } });
  }
  return null;
}
