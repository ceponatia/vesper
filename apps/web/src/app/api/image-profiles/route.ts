import type { NextRequest } from "next/server";
import { imageProfileDisclosure, imageProfileTaskSchema } from "@vesper/image-system/catalog";
import { imageModelOptionLabel } from "@/lib/image-model-option-label";
import { selectCatalogProfile } from "@/server/images/image-model-catalog";
import { jsonError, jsonOk, withUser } from "@/server/api";
import { loadImageModelProfilesForTask } from "@/server/images";

/**
 * The profile list the player-facing pickers read. Ordinary users, not admins:
 * choosing which profile paints your portrait or scene is a normal affordance —
 * only MANAGING profiles is admin-only, under
 * `/api/admin/self/image-models/…/profiles`.
 *
 * `?task=` is required, because "offered" is a fact about one task: the list is
 * `loadImageModelProfilesForTask`'s answer — the profile enabled, the model
 * present and allowed by the task's legacy surface toggle, the pair eligible —
 * which is EXACTLY the candidate set `resolveImageProfileForTask` accepts, so
 * the picker can never show a choice resolution would then decline (the
 * `image_profile.pick_unavailable` window this endpoint closes).
 *
 * The wire shape is a picker OPTION, not the profile row: id, grouping label,
 * and the model's operator warning, which a player sees BEFORE choosing rather
 * than after a refused render. Model internals stay off this surface.
 */
export const GET = withUser(async (user, req: NextRequest) => {
  const search = new URL(req.url).searchParams;
  const requested = imageProfileTaskSchema.safeParse(search.get("task"));
  if (!requested.success) {
    return jsonError("image_profile.unknown_task", "pass ?task=<image profile task>", 400);
  }
  const repair = search.get("workflow") === "faceRepair";
  if (repair && user.role !== "admin") return jsonError("not_found", "not found", 404);
  if (repair && requested.data !== "variant") {
    return jsonError("image_profile.unknown_task", "Face repair requires a variant profile", 400);
  }
  const offered = await loadImageModelProfilesForTask(requested.data, undefined, repair ? "faceRepair" : undefined);
  const stored = search.get("stored") || null;
  const resolved = selectCatalogProfile(offered, requested.data, stored);
  return jsonOk({
    profiles: offered.map(({ profile, model }) => {
      const disclosure = imageProfileDisclosure(profile, model);
      return {
        id: profile.id,
        label: profile.label,
        task: profile.task,
        isDefault: profile.isDefault,
        modelId: model.id,
        modelLabel: imageModelOptionLabel(model),
        modelSlug: model.slug,
        operatorWarning: model.operatorWarning,
        ...disclosure,
      };
    }),
    resolved: resolved
      ? {
          requested: stored,
          profileId: resolved.profile.id,
          profileLabel: resolved.profile.label,
          modelId: resolved.model.id,
          modelLabel: imageModelOptionLabel(resolved.model),
          substituted: false,
          ...imageProfileDisclosure(resolved.profile, resolved.model),
        }
      : null,
  });
});
