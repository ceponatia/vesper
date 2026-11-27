import { catalogDescription, catalogProviderName, type ImageCatalogModel } from "@/contracts/images/image-model-catalog";
import type { ImageModel, ImageModelProfile, ImageProfileTask } from "@/lib/client/api";

export type CatalogTask = "all" | ImageProfileTask;
export type CatalogSort = "alphabetical" | "provider";

const catalogCollator = new Intl.Collator("en", { sensitivity: "base", numeric: true });

/** Order only the Settings list; never mutate the registry shared with other consumers. */
export function sortModelCatalog<T extends ImageCatalogModel>(
  models: readonly T[],
  sort: CatalogSort,
): T[] {
  return [...models].sort((a, b) => {
    if (a.enabled !== b.enabled) return a.enabled ? -1 : 1;
    if (sort === "provider") {
      const providerOrder = catalogCollator.compare(catalogProviderName(a.slug), catalogProviderName(b.slug));
      if (providerOrder !== 0) return providerOrder;
    }
    return catalogCollator.compare(catalogDescription(a), catalogDescription(b)) ||
      (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
  });
}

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
    provider: catalogProviderName(model.slug),
    enabledProfiles,
    defaultTasks,
    capability,
  };
}

export function filterModelCatalog<T extends ImageModel>(
  models: readonly T[],
  profilesByModel: ReadonlyMap<string, readonly ImageModelProfile[]>,
  search: string,
  task: CatalogTask,
): T[] {
  const query = search.trim().toLocaleLowerCase();
  return models.filter((model) => {
    const provider = catalogProviderName(model.slug).toLocaleLowerCase();
    const searchMatches =
      query.length === 0 ||
      catalogDescription(model).toLocaleLowerCase().includes(query) ||
      model.slug.toLocaleLowerCase().includes(query) ||
      provider.includes(query);
    if (!searchMatches) return false;
    if (task === "all") return true;
    const profiles = profilesByModel.get(model.id) ?? [];
    return profiles.some((profile) => profile.enabled && profile.task === task);
  });
}
