"use client";

import { catalogDescription, catalogWorkflows, type ImageCatalogModel } from "@/contracts/images/image-model-catalog";
import { imageProfileTasks } from "@vesper/image-system/catalog";
import { useRef, useState } from "react";
import {
  adminImageModelsApi,
  meApi,
  type ImageModel,
  type ImageModelProfile,
} from "@/lib/client/api";
import { useAsyncData } from "@/components/hooks/use-async";
import { PageContainer } from "@/components/shell/app-shell";
import { Button } from "@/components/ui/button";
import { ConfirmDialog } from "@/components/ui/confirm-dialog";
import { ErrorState } from "@/components/ui/error-state";
import { Field } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { Select } from "@/components/ui/select";
import { Sheet } from "@/components/ui/sheet";
import { Skeleton } from "@/components/ui/skeleton";
import { Tabs } from "@/components/ui/tabs";
import { useToast } from "@/components/ui/toast";
import { TASK_LABELS } from "./image-admin-shared";
import { filterModelCatalog, sortModelCatalog, summarizeModelCatalog, type CatalogSort, type CatalogTask } from "./image-model-catalog";
import { ImageModelRegistrationDialog } from "./image-model-registration-dialog";
import { ImageLoraLibrary } from "./image-lora-library";
import { ImageWorkflowDefaults } from "./image-workflow-defaults";
import { ModelRow, type ImageModelPatchBody } from "./image-model-row";

type CatalogTab = "models" | "loras" | "defaults";

const CATALOG_TABS = [
  { id: "models", label: "Models" },
  { id: "loras", label: "LoRA Library" },
  { id: "defaults", label: "Defaults" },
] as const;

/** Admin-only image-model catalog, profiles, and curated LoRA library. */
export function ImageModelsPage() {
  const me = useAsyncData(() => meApi.get(), []);
  const registry = useAsyncData(() => adminImageModelsApi.list(), []);
  const toast = useToast();
  const addTriggerRef = useRef<HTMLButtonElement>(null);
  const detailTriggerRef = useRef<HTMLButtonElement>(null);
  const detailActionTriggerRef = useRef<HTMLElement>(null);
  const catalogScrollTop = useRef(0);

  const [catalogTab, setCatalogTab] = useState<CatalogTab>("models");
  const [search, setSearch] = useState("");
  const [taskFilter, setTaskFilter] = useState<CatalogTask>("all");
  const [sort, setSort] = useState<CatalogSort>("alphabetical");
  const [selectedModelId, setSelectedModelId] = useState<string | null>(null);
  const [createdModel, setCreatedModel] = useState<ImageCatalogModel | null>(null);
  const [addOpen, setAddOpen] = useState(false);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [profileSaving, setProfileSaving] = useState(false);
  const [pendingDelete, setPendingDelete] = useState<ImageModel | null>(null);

  const isAdmin = me.data?.role === "admin";
  const models = registry.data?.models ?? [];
  const profiles = registry.data?.profiles ?? [];
  const profilesByModel = new Map<string, ImageModelProfile[]>();
  for (const profile of profiles) {
    const modelProfiles = profilesByModel.get(profile.imageModelId);
    if (modelProfiles === undefined) profilesByModel.set(profile.imageModelId, [profile]);
    else modelProfiles.push(profile);
  }
  const selectedModel =
    selectedModelId === null
      ? undefined
      : (models.find((model) => model.id === selectedModelId) ??
        (createdModel?.id === selectedModelId ? createdModel : undefined));
  const visibleModels = sortModelCatalog(filterModelCatalog(models, profilesByModel, search, taskFilter), sort);

  const profilesFor = (model: ImageModel): ImageModelProfile[] => profilesByModel.get(model.id) ?? [];
  const restoreFocus = (element: HTMLElement | null) => {
    requestAnimationFrame(() => element?.focus({ preventScroll: true }));
  };
  const returnToCatalog = (trigger: HTMLElement | null) => {
    requestAnimationFrame(() => {
      window.scrollTo({ top: catalogScrollTop.current, behavior: "instant" });
      trigger?.focus({ preventScroll: true });
    });
  };
  const closeDetail = () => {
    if (profileSaving) return;
    setPendingDelete(null);
    setSelectedModelId(null);
    returnToCatalog(detailTriggerRef.current);
  };
  const closeAdd = () => {
    setAddOpen(false);
    restoreFocus(addTriggerRef.current);
  };

  const onRegistered = (model: ImageCatalogModel) => {
    setCatalogTab("models");
    setAddOpen(false);
    setCreatedModel(model);
    detailTriggerRef.current = addTriggerRef.current;
    setSelectedModelId(model.id);
    toast.push({ title: `Added ${model.description}`, tone: "success" });
    registry.reload({ silent: true, reconcile: (current) => ({
      ...current,
      models: current.models.some((entry) => entry.id === model.id)
        ? current.models.map((entry) => entry.id === model.id ? model : entry)
        : [...current.models, model],
    }) });
  };

  const patch = async (model: ImageModel, body: ImageModelPatchBody) => {
    setBusyId(model.id);
    const result = await adminImageModelsApi.update(model.id, body);
    setBusyId(null);
    if (!result.ok) {
      toast.push({ title: "Update failed", description: result.error.message, tone: "error" });
      return;
    }
    const enabled = body.enabled;
    registry.reload({
      silent: true,
      ...(enabled === undefined ? {} : {
        reconcile: (current) => ({
          ...current,
          models: current.models.map((entry) => entry.id === model.id ? { ...entry, enabled } : entry),
        }),
      }),
    });
  };

  const confirmDelete = async () => {
    if (pendingDelete === null) return;
    setBusyId(pendingDelete.id);
    const result = await adminImageModelsApi.remove(pendingDelete.id);
    setBusyId(null);
    if (!result.ok) {
      toast.push({ title: "Delete failed", description: result.error.message, tone: "error" });
      return;
    }
    const removed = pendingDelete;
    setPendingDelete(null);
    setSelectedModelId(null);
    returnToCatalog(addTriggerRef.current);
    toast.push({ title: `${catalogDescription(removed)} removed`, tone: "success" });
    registry.reload({ silent: true });
  };

  if (me.loading && !me.data) {
    return (
      <PageContainer>
        <Skeleton className="h-8 w-56" />
      </PageContainer>
    );
  }

  if (!isAdmin) {
    return (
      <PageContainer>
        <h1 className="prose-display text-2xl">Image models</h1>
        <p className="mt-2 text-sm text-paper-400">This page is only available to administrators.</p>
      </PageContainer>
    );
  }

  return (
    <PageContainer>
      <header className="mb-6">
        <h1 className="prose-display text-2xl">Image models</h1>
        <p className="mt-1 text-sm text-paper-400">
          Enable an endpoint to make it available to compatible workflows. Choose workflow defaults in Defaults.
        </p>
      </header>

      <Tabs
        tabs={CATALOG_TABS}
        value={catalogTab}
        onChange={setCatalogTab}
        idPrefix="image-model-catalog"
        ariaLabel="Image model administration"
      />

      <section
          id="image-model-catalog-panel-models"
          role="tabpanel"
          aria-labelledby="image-model-catalog-tab-models"
          className="pt-5"
          hidden={catalogTab !== "models"}
      >
          <div className="flex flex-wrap items-end justify-between gap-3">
            <div className="flex min-w-0 flex-1 flex-wrap gap-3">
              <Field label="Search models" className="min-w-0 flex-[1_1_14rem]">
                {(id) => (
                  <Input
                    id={id}
                    value={search}
                    onChange={(event) => setSearch(event.target.value)}
                    placeholder="Name, provider, or path"
                  />
                )}
              </Field>
              <Field label="Task" className="w-44 max-w-full">
                {(id) => (
                  <Select id={id} value={taskFilter} onChange={(event) => setTaskFilter(event.target.value as CatalogTask)}>
                    <option value="all">All tasks</option>
                    {imageProfileTasks.map((task) => (
                      <option key={task} value={task}>
                        {TASK_LABELS[task]}
                      </option>
                    ))}
                  </Select>
                )}
              </Field>
              <Field label="Sort by" className="w-36 max-w-full">
                {(id) => (
                  <Select
                    id={id}
                    value={sort}
                    onChange={(event) => setSort(event.target.value === "provider" ? "provider" : "alphabetical")}
                  >
                    <option value="alphabetical">Alphabetical</option>
                    <option value="provider">Provider</option>
                  </Select>
                )}
              </Field>
            </div>
            <Button
              variant="primary"
              aria-label="Add image model"
              aria-haspopup="dialog"
              onClick={(event) => {
                catalogScrollTop.current = window.scrollY;
                addTriggerRef.current = event.currentTarget;
                setAddOpen(true);
              }}
            >
              Add
            </Button>
          </div>

          {registry.error ? <ErrorState error={registry.error} onRetry={() => registry.reload()} /> : null}
          {registry.loading && !registry.data ? <Skeleton className="mt-4 h-24 w-full" /> : null}

          <div className="mt-4 divide-y divide-ink-700 rounded-card border border-ink-600 bg-ink-850">
            {visibleModels.map((model) => {
              const summary = summarizeModelCatalog(model, profilesFor(model));
              return (
                <button
                  key={model.id}
                  type="button"
                  aria-haspopup="dialog"
                  onClick={(event) => {
                    catalogScrollTop.current = window.scrollY;
                    detailTriggerRef.current = event.currentTarget;
                    setSelectedModelId(model.id);
                  }}
                  className="block w-full cursor-pointer px-4 py-3 text-left transition-colors hover:bg-ink-800 focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-accent-400"
                >
                  <div className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1">
                    <span className="font-medium text-paper-100">{model.description}</span>
                    <span className="text-xs text-paper-400">{summary.provider}</span>
                  </div>
                  <div className="mt-1 flex flex-wrap gap-x-4 gap-y-1 text-xs text-paper-400">
                    <span>
                      {summary.enabledProfiles.length === 0
                        ? "No enabled profiles"
                        : `${summary.enabledProfiles.length} enabled profile${summary.enabledProfiles.length === 1 ? "" : "s"}`}
                    </span>
                    <span>
                      {summary.defaultTasks.length === 0
                        ? "No task defaults"
                        : `Defaults: ${summary.defaultTasks.map((task) => TASK_LABELS[task]).join(", ")}`}
                    </span>
                    <span>{model.enabled ? "Enabled" : "Disabled"}</span>
                    <span>{model.unavailable ?? summary.capability}</span>
                  </div>
                  <p className="mt-1 text-xs text-paper-400">
                    {Object.entries(catalogWorkflows).filter(([key]) => model.workflows[key] === null)
                      .map(([, name]) => name).join(" · ") || "Unavailable for selection"}
                  </p>
                  <span className="mt-1 block truncate font-mono text-[11px] text-paper-500">{model.slug}</span>
                </button>
              );
            })}
            {registry.data !== null && visibleModels.length === 0 ? (
              <p className="px-4 py-6 text-sm text-paper-500">
                {models.length === 0 ? "No models registered. Add a model to begin." : "No models match this search and task filter."}
              </p>
            ) : null}
          </div>
      </section>
      <section
        id="image-model-catalog-panel-loras"
        role="tabpanel"
        aria-labelledby="image-model-catalog-tab-loras"
        className="pt-5"
        hidden={catalogTab !== "loras"}
      >
        <ImageLoraLibrary models={models} />
      </section>

      <section
        id="image-model-catalog-panel-defaults"
        role="tabpanel"
        aria-labelledby="image-model-catalog-tab-defaults"
        className="pt-5"
        hidden={catalogTab !== "defaults"}
      >
        {catalogTab === "defaults" && <ImageWorkflowDefaults onChanged={() => registry.reload({ silent: true })} />}
      </section>

      {addOpen ? <ImageModelRegistrationDialog onClose={closeAdd} onRegistered={onRegistered} /> : null}

      <Sheet open={selectedModel !== undefined} onClose={closeDetail} title={selectedModel ? catalogDescription(selectedModel) : "Image model"} size="detail">
        {selectedModel !== undefined ? (
          <div className="p-4">
            <ModelRow
              model={selectedModel}
              profiles={profilesFor(selectedModel)}
              busy={busyId === selectedModel.id || profileSaving}
              onPatch={(body) => void patch(selectedModel, body)}
              onDelete={() => {
                detailActionTriggerRef.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
                setPendingDelete(selectedModel);
              }}
              onChanged={() => registry.reload({ silent: true })}
              onProfileSavingChange={setProfileSaving}
            />
            <ConfirmDialog
              open={pendingDelete !== null}
              onClose={() => {
                setPendingDelete(null);
                restoreFocus(detailActionTriggerRef.current);
              }}
              onConfirm={() => void confirmDelete()}
              title={`Remove ${pendingDelete ? catalogDescription(pendingDelete) : "this model"}?`}
              confirmLabel="Remove"
              busy={busyId === pendingDelete?.id}
            >
              It disappears from every picker, and its profiles go with it. Existing images are untouched, and any saved selection pointing at it needs a new choice.
            </ConfirmDialog>
          </div>
        ) : null}
      </Sheet>
    </PageContainer>
  );
}
