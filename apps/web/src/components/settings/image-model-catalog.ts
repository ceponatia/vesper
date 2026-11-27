import { imageModelProvider, type ImageModelProvider } from "@vesper/image-system/catalog";
import type { ImageModel, ImageModelProfile, ImageProfileTask } from "@/lib/client/api";

export type CatalogTask = "all" | ImageProfileTask;

const PROVIDER_LABELS: Record<ImageModelProvider, string> = {
  civitai: "Civitai",
  fal: "Fal.ai",
  replicate: "Replicate",
  wiro: "Wiro",
};

export interface ModelCatalogSummary {
  provider: string;
  enabledProfiles: ImageModelProfile[];
  defaultTasks: ImageProfileTask[];
  capability: string;
}

/**
 * Catalog facts deliberately look only at enabled profiles. A disabled profile
 * is useful historical configuration, but it must not make a task filter or an
 * availability count imply that a model can presently serve that task.
 */
export function summarizeModelCatalog(
  model: ImageModel,
  profiles: readonly ImageModelProfile[],
): ModelCatalogSummary {
  const enabledProfiles = profiles.filter((profile) => profile.enabled);
  const defaultTasks = enabledProfiles
    .filter((profile) => profile.isDefault)
    .map((profile) => profile.task);
  const capability =
    model.canGenerate && model.canEdit
      ? "Generates and edits"
      : model.canGenerate
        ? "Generates"
        : model.canEdit
          ? "Edits"
          : "No detected image capability";

  return {
    provider: PROVIDER_LABELS[imageModelProvider(model.slug)],
    enabledProfiles,
    defaultTasks,
    capability,
  };
}

export function filterModelCatalog(
  models: readonly ImageModel[],
  profilesByModel: ReadonlyMap<string, readonly ImageModelProfile[]>,
  search: string,
  task: CatalogTask,
): ImageModel[] {
  const query = search.trim().toLocaleLowerCase();
  return models.filter((model) => {
    const provider = PROVIDER_LABELS[imageModelProvider(model.slug)].toLocaleLowerCase();
    const searchMatches =
      query.length === 0 ||
      model.label.toLocaleLowerCase().includes(query) ||
      model.slug.toLocaleLowerCase().includes(query) ||
      provider.includes(query);
    if (!searchMatches) return false;
    if (task === "all") return true;
    const profiles = profilesByModel.get(model.id) ?? [];
    return profiles.some((profile) => profile.enabled && profile.task === task);
  });
}
