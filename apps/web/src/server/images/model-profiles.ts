import { and, asc, eq, getTableColumns, like, ne } from "drizzle-orm";
import {
  type ImageModelProfile,
  imageModelProfileSchema,
  type ImageProfileTask,
  type ResolvedImageProfile,
} from "@vesper/image-system";
import {
  imageModelProvider,
  type ImageModelProfileCreateRequest,
  type ImageModelProfileUpdateRequest,
  validateImageProfileConfiguration,
  withReviewedProfileDefaults,
} from "@vesper/image-system/catalog";
import { diag, type DiagnosticSink } from "@/contracts/diagnostics";
import { isDefaultImageProfileSelection, isWiroProfileTask, LEGACY_SCENE_DEFAULT_ALIAS, usesWiroGameplayAssetTask } from "@/contracts/images/image-model-catalog";
import { newId } from "@/lib/ids";
import { db, imageModelProfiles, imageModels } from "../db";
import { loadImageCatalog, profileWorkflowProblem, selectCatalogProfile, wiroProfileConfigurationProblem } from "./image-model-catalog";
import { activeImageModelCondition, loadImageModel, loadImageModels, parseRegistryRows } from "./models";

/**
 * The profile registry's server seam.
 *
 * `./models` answers "which model may a surface use". This module answers the
 * narrower question the render path actually has: "which model AND which
 * configuration of it should this job run with" — a profile joined to its model,
 * with the ineligible combinations already removed.
 *
 * EVERY render lane resolves here. The portrait, variant, scene, item, location,
 * chat-look and chat-place lanes each call `resolveImageProfileForTask` for their
 * own task and hand the result to `renderImageIntent`; the fixed
 * identity-reference trial resolves its cells' profiles by id through the same
 * registry. Model-level resolution no longer exists — `resolveSurfaceModel` was
 * deleted when the lanes moved over (capabilities slice 2), because two resolvers
 * answering "which model runs this job" is how a picker and a render come to
 * disagree.
 *
 * The migration was payload-neutral by construction: each of the 17 seeded
 * profiles describes exactly what its lane already did, so swapping the resolver
 * changed which ROW the answer came from, not what the provider received.
 *
 * The app catalog checks availability and workflow restrictions. The package
 * checks the underlying model and profile operation.
 */

/** Profiles for active registry models, sort-ordered, with unparseable rows skipped. */
export async function loadImageModelProfiles(sink?: DiagnosticSink): Promise<ImageModelProfile[]> {
  const rows = await db()
    .select(getTableColumns(imageModelProfiles))
    .from(imageModelProfiles)
    .innerJoin(imageModels, eq(imageModelProfiles.imageModelId, imageModels.id))
    .where(activeImageModelCondition())
    .orderBy(asc(imageModelProfiles.sort));
  return parseRegistryRows(
    rows,
    imageModelProfileSchema,
    {
      code: "image_profile.row_invalid",
      message: "an image_model_profiles row failed to parse and was skipped",
      path: "image_model_profiles",
    },
    sink,
  );
}

/**
 * Both collections a profile question needs, loaded together.
 *
 * A profile is meaningless without its model — eligibility is a fact about the
 * pair — so every entry point below needs both, and loading them in one place is
 * what keeps a caller from resolving against a stale half. Concurrent because the
 * two selects are independent and the render path pays this on every image.
 *
 * The sink is threaded through BOTH loads: a dropped profile row and a dropped
 * model row are equally capable of silently shrinking the offered set, and only the
 * loader knows which row it was.
 */
async function loadProfileRegistry(
  sink?: DiagnosticSink,
): Promise<{ profiles: ImageModelProfile[]; models: Awaited<ReturnType<typeof loadImageModels>> }> {
  const [models, profiles] = await Promise.all([loadImageModels(sink), loadImageModelProfiles(sink)]);
  return { profiles, models };
}

/**
 * Every profile a task may actually be offered, joined to its model and in sort
 * order — what a picker lists.
 *
 * Disabled profiles, profiles whose model row is gone or unparseable, models the
 * task's legacy surface toggle excludes, and pairs `profileEligibility` refuses are
 * all already absent. Computing the offered set through the same helper the
 * resolver uses is what stops a picker from showing a choice resolution would then
 * decline.
 */
export async function loadImageModelProfilesForTask(
  task: ImageProfileTask,
  sink?: DiagnosticSink,
  workflow?: "faceRepair",
): Promise<ResolvedImageProfile[]> {
  const { profiles, models: stored } = await loadProfileRegistry(sink);
  const enabledWiroIds = new Set(stored
    .filter((model) => model.enabled !== false && imageModelProvider(model.slug) === "wiro").map(({ id }) => id));
  const models = !workflow && isWiroProfileTask(task) &&
    profiles.some((profile) => profile.task === task && profile.enabled && enabledWiroIds.has(profile.imageModelId))
    ? await loadImageCatalog(sink)
    : stored.filter((model) => imageModelProvider(model.slug) !== "wiro");
  const byId = new Map(models.map((model) => [model.id, model]));
  return profiles.flatMap((profile) => {
    const model = byId.get(profile.imageModelId);
    return profile.task === task && model && !profileWorkflowProblem(model, profile, workflow) ? [{ profile, model }] : [];
  });
}

/** Use the same exact default resolution in the picker and in production execution. */
export async function resolveOfferedImageProfile(
  offered: readonly ResolvedImageProfile[],
  task: ImageProfileTask,
  stored: string | null | undefined,
  specialized = false,
): Promise<ResolvedImageProfile | null> {
  if (!specialized && isDefaultImageProfileSelection(task, stored)) {
    const [saved] = await db().select({ id: imageModelProfiles.id }).from(imageModelProfiles)
      .where(and(eq(imageModelProfiles.task, task), eq(imageModelProfiles.isDefault, true), eq(imageModelProfiles.enabled, true))).limit(1);
    if (saved) return offered.find(({ profile }) => profile.id === saved.id) ?? null;
    if (usesWiroGameplayAssetTask(task)) {
      // Disabling an explicitly chosen Wiro gameplay default must not make a
      // render silently bill a different provider. Choosing another default
      // clears this marker along with the rest of the task's defaults.
      const [disabledWiroDefault] = await db().select({ id: imageModelProfiles.id }).from(imageModelProfiles)
        .innerJoin(imageModels, eq(imageModels.id, imageModelProfiles.imageModelId))
        .where(and(eq(imageModelProfiles.task, task), eq(imageModelProfiles.isDefault, true),
          eq(imageModelProfiles.enabled, false), like(imageModels.slug, "wiro/%")))
        .limit(1);
      if (disabledWiroDefault) return null;
    }
  }
  return selectCatalogProfile(offered, task, stored);
}

/** Resolve an explicit pick exactly. Only an implicit selection follows task defaults. */
export async function resolveImageProfileForTask(
  task: ImageProfileTask,
  stored: string | null | undefined,
  sink?: DiagnosticSink,
  workflow?: "faceRepair",
): Promise<ResolvedImageProfile | null> {
  const offered = await loadImageModelProfilesForTask(task, sink, workflow);
  const resolved = await resolveOfferedImageProfile(offered, task, stored, workflow !== undefined);
  if (!resolved) {
    const explicit = !isDefaultImageProfileSelection(task, stored);
    sink?.push(diag(
      "error",
      explicit ? "image_profile.pick_unavailable" : "image_profile.none_offered",
      explicit ? "The selected image model is unavailable. Choose an enabled profile." : "No image model profile is offered for this task.",
      { path: "image_model_profiles", context: { task, stored } },
    ));
  }
  if (resolved && task === "scene" && stored === LEGACY_SCENE_DEFAULT_ALIAS) {
    sink?.push(diag("warn", "image_profile.pick_unavailable", "The legacy scene choice uses the task default.", {
      path: "image_model_profiles", context: { task, stored, used: resolved.profile.id, model: resolved.model.slug },
    }));
  }
  return resolved;
}

// ---------------------------------------------------------------------------
// Admin CRUD — the LoRA
// library's idiom: rows parsed at the boundary, cross-row rules judged against
// the MERGED row, refusals returned as typed results the route maps to 400s.
// ---------------------------------------------------------------------------

/**
 * A mutation's result: the row as it now stands, or the typed reason it was
 * refused. `conflict` is separate from `invalid` because it maps to a 409 and a
 * different fix: the request is well-formed, another ROW is in the way.
 */
export type ImageModelProfileMutation =
  | { ok: true; profile: ImageModelProfile }
  | { ok: false; code: "not_found" | "invalid" | "conflict"; message: string };

/** One active model's profile by id, or null when it is missing or unreadable (the LoRA rule: a row
 * that cannot parse cannot be edited into shape through a partial merge).
 * Exported for the version service's smoke test, which needs exactly one
 * profile row and should not load and parse the whole registry to find it. */
export async function loadImageModelProfileById(profileId: string): Promise<ImageModelProfile | null> {
  const [row] = await db()
    .select(getTableColumns(imageModelProfiles))
    .from(imageModelProfiles)
    .innerJoin(imageModels, eq(imageModelProfiles.imageModelId, imageModels.id))
    .where(and(eq(imageModelProfiles.id, profileId), activeImageModelCondition()))
    .limit(1);
  if (!row) return null;
  const parsed = imageModelProfileSchema.safeParse(row);
  return parsed.success ? parsed.data : null;
}

/**
 * The two pre-checks the database constraints back up, judged here so an
 * operator reads a sentence instead of a raw unique-violation. The constraints
 * remain the backstop for a concurrent write; these exist for the message.
 */
async function profileConflict(profile: ImageModelProfile): Promise<string | null> {
  const [duplicateKey] = await db()
    .select({ id: imageModelProfiles.id })
    .from(imageModelProfiles)
    .where(
      and(
        eq(imageModelProfiles.imageModelId, profile.imageModelId),
        eq(imageModelProfiles.key, profile.key),
        ne(imageModelProfiles.id, profile.id),
      ),
    )
    .limit(1);
  if (duplicateKey) return `this model already has a profile with the key “${profile.key}”`;

  if (profile.isDefault && profile.enabled) {
    const [existingDefault] = await db()
      .select({ id: imageModelProfiles.id, label: imageModelProfiles.label })
      .from(imageModelProfiles)
      .where(
        and(
          eq(imageModelProfiles.task, profile.task),
          eq(imageModelProfiles.isDefault, true),
          eq(imageModelProfiles.enabled, true),
          ne(imageModelProfiles.id, profile.id),
        ),
      )
      .limit(1);
    if (existingDefault) {
      return `“${existingDefault.label}” is already the ${profile.task} default — untick it first (one enabled default per task)`;
    }
  }
  return null;
}

/**
 * Add one profile beneath a model.
 *
 * A profile created for a REVIEWED model carries that model's reviewed settings
 * from the moment it exists (`withReviewedProfileDefaults`). They are the
 * profile's own stored values — the same two columns migrations 0110/0122 wrote
 * onto the built-in rows — because the profile is the one owner of them: a new
 * row that omitted them would render the model on the wrapper defaults the
 * reviewed judgment exists to correct, and nothing downstream would say so.
 * The REQUEST wins on every key it states, so seeding can only supply a setting
 * the admin did not mention.
 *
 * Seeding happens BEFORE validation, deliberately. A reviewed setting the model
 * cannot carry — an override key an unprobed version cannot validate — is then
 * refused at save by the existing check, naming the field and the fix
 * ("re-probe it first"), instead of being stored as a row whose reviewed
 * settings would be silently dropped at every render. Editing does NOT seed: an
 * existing row already carries its values, and an admin who removes one is
 * choosing.
 *
 * The would-be row is validated as the render path will read it: eligibility
 * and override keys against the PARENT model (`validateImageProfileConfiguration`
 * — a row every resolution would silently skip is refused at save, with the
 * reason), then the two uniqueness pre-checks. The id is ours to mint, and a
 * row assembled from a request that passed the contract schema cannot fail to
 * parse back.
 */
async function resolveEditableProfileModel(modelId: string, profile: ImageModelProfile) {
  const stored = await loadImageModel(modelId);
  if (!stored || imageModelProvider(stored.slug) !== "wiro") return { model: stored, problem: null };
  const model = (await loadImageCatalog()).find((endpoint) => endpoint.id === stored.id);
  return { model: model ?? stored, problem: model
    ? wiroProfileConfigurationProblem(model, profile)
    : "The Wiro endpoint is not ready" };
}

export async function createImageModelProfile(
  modelId: string,
  request: ImageModelProfileCreateRequest,
): Promise<ImageModelProfileMutation> {
  const stored = await loadImageModel(modelId);
  if (!stored) return { ok: false, code: "not_found", message: "image model not found" };

  const seeded = { ...request, ...withReviewedProfileDefaults(stored, request) };
  const row: ImageModelProfile = { id: newId(), imageModelId: modelId, builtin: false, ...seeded };
  const { model, problem } = imageModelProvider(stored.slug) === "wiro"
    ? await resolveEditableProfileModel(modelId, row)
    : { model: stored, problem: null };
  if (problem || !model) return { ok: false, code: "invalid", message: problem ?? "image model not found" };
  const issues = validateImageProfileConfiguration(row, model);
  if (issues.length > 0) {
    return { ok: false, code: "invalid", message: issues.map((issue) => issue.message).join("; ") };
  }
  const conflict = await profileConflict(row);
  if (conflict) return { ok: false, code: "conflict", message: conflict };

  await db().insert(imageModelProfiles).values(row);
  return { ok: true, profile: imageModelProfileSchema.parse(row) };
}

/**
 * Edit one profile.
 *
 * Every rule that spans fields the request did not send — eligibility after an
 * operation or task change, override keys, the duplicate key, the
 * second-default — is re-judged against the MERGED row, because this is the
 * only place that can see the fields the PATCH left alone. Disabling (or
 * un-defaulting) a task's only default is deliberately allowed: resolution
 * degrades to the next candidate by design, and a guard here would make
 * "switch the default to another model" a forbidden two-step.
 *
 * Configuration validation runs ONLY when the merged row is ENABLED. A disabled
 * row is out of every candidate list, so nothing can resolve to it — and gating
 * its edits on validity would make the activation flow's "disable that profile
 * and retry" advice impossible for exactly the rows that need it (a profile
 * whose stored config went invalid under a new version, or a seeded row like
 * 0107's Portrait Quality whose `go_fast` override cannot validate until the
 * model is probed). Enabling, or editing while enabled, validates as before.
 */
export async function updateImageModelProfile(
  modelId: string,
  profileId: string,
  request: ImageModelProfileUpdateRequest,
): Promise<ImageModelProfileMutation> {
  const existing = await loadImageModelProfileById(profileId);
  // A profile reached under the wrong model's URL is the same 404 as a missing
  // one — the collapsed shape every resource route answers with.
  if (!existing || existing.imageModelId !== modelId) {
    return { ok: false, code: "not_found", message: "image model profile not found" };
  }
  if (Object.keys(request).length === 0) return { ok: true, profile: existing };

  const merged: ImageModelProfile = { ...existing, ...request };
  const changedIdentity = merged.task !== existing.task || merged.key !== existing.key;
  if (changedIdentity) {
    const stored = await loadImageModel(merged.imageModelId);
    if (stored && imageModelProvider(stored.slug) === "wiro") {
      return { ok: false, code: "invalid", message: "Add a separate Wiro task profile instead of changing its task or key." };
    }
  }
  if (merged.enabled) {
    const { model, problem } = await resolveEditableProfileModel(merged.imageModelId, merged);
    if (problem) return { ok: false, code: "invalid", message: problem };
    if (!model) {
      // Unreachable while the FK cascade holds (a deleted model deletes its
      // profiles), kept because an unparseable model row reads the same here.
      return { ok: false, code: "invalid", message: "the profile's model cannot be loaded" };
    }
    const issues = validateImageProfileConfiguration(merged, model);
    if (issues.length > 0) {
      return { ok: false, code: "invalid", message: issues.map((issue) => issue.message).join("; ") };
    }
  }
  const conflict = await profileConflict(merged);
  if (conflict) return { ok: false, code: "conflict", message: conflict };

  await db().update(imageModelProfiles).set(request).where(eq(imageModelProfiles.id, profileId));
  // The merged row IS what the update wrote — `existing` parsed, `request`
  // passed the boundary schema — so a re-read would only repeat the merge.
  return { ok: true, profile: merged };
}

/**
 * Remove one profile. Deleting a task's only default — or the only profile a
 * stored pick names — is deliberately allowed, on the model registry's
 * precedent. An explicit pick that named it reports `image_profile.pick_unavailable`.
 * Implicit selections continue through the task's offered defaults.
 */
export async function deleteImageModelProfile(modelId: string, profileId: string): Promise<boolean> {
  const existing = await loadImageModelProfileById(profileId);
  if (!existing || existing.imageModelId !== modelId) return false;
  await db().delete(imageModelProfiles).where(eq(imageModelProfiles.id, profileId));
  return true;
}
