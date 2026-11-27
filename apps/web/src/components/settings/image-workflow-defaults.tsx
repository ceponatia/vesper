"use client";

import { useState } from "react";
import { useAsyncData } from "@/components/hooks/use-async";
import { ErrorState } from "@/components/ui/error-state";
import { Field } from "@/components/ui/field";
import { Select } from "@/components/ui/select";
import { Skeleton } from "@/components/ui/skeleton";
import { useToast } from "@/components/ui/toast";
import {
  imageWorkflowDefaultsSchema,
  referenceDefaultSlot,
  SHARED_REFERENCE_DEFAULT,
  workflowDefaultTasks,
  type WorkflowDefaultTask,
} from "@/contracts/images/image-workflow-defaults";
import { referenceViewAngleIds } from "@/contracts/images/reference-views";
import { apiGet, apiPatch } from "@/lib/client/api/http";
import type { z } from "zod";

const uri = "/api/admin/self/image-models/defaults";
type Defaults = z.infer<typeof imageWorkflowDefaultsSchema>;
type Row = Defaults["defaults"][number];

const TASK_NAMES: Record<WorkflowDefaultTask, string> = {
  portrait: "New Portrait",
  variant: "New Variant",
  scene: "Scene Images",
  item: "Item Images",
  location: "Location Images",
  chat_look: "Chat Character Images",
  chat_place: "Chat Location Images",
};
const ANGLES = ["Front", "Back", "Left", "Right"] as const;

export function ImageWorkflowDefaults({ onChanged }: { onChanged: () => void }) {
  const data = useAsyncData(() => apiGet(imageWorkflowDefaultsSchema, uri), []);
  const [saving, setSaving] = useState(false);
  const toast = useToast();

  async function save(key: Row["key"], profileId: string | null) {
    setSaving(true);
    const result = await apiPatch(imageWorkflowDefaultsSchema, uri, { key, profileId });
    setSaving(false);
    if (!result.ok) {
      toast.push({ title: "Default not saved", description: result.error.message, tone: "error" });
      return;
    }
    data.reload({ silent: true, reconcile: () => result.data });
    onChanged();
  }

  if (data.error) return <ErrorState error={data.error} onRetry={() => data.reload()} />;
  if (!data.data) return <Skeleton className="h-24 w-full" />;
  const rows = new Map(data.data.defaults.map((row) => [row.key, row]));

  function field(key: Row["key"], label: string, inherit?: string) {
    const row = rows.get(key);
    if (!row) return null;
    const unavailable = row.selection !== null && !row.options.some(({ id }) => id === row.selection);
    return (
      <Field
        key={key}
        label={label}
        hint={row.problem ?? (row.effectiveLabel ? `Uses ${row.effectiveLabel}` : undefined)}
      >
        {(id) => (
          <Select id={id} value={row.selection ?? ""} disabled={saving || row.options.length === 0 && !inherit}
            onChange={(event) => void save(key, event.target.value || null)}>
            {(inherit || row.selection === null) && <option value="" disabled={!inherit}>{inherit ?? "Choose a default"}</option>}
            {unavailable && <option value={row.selection ?? ""} disabled>{row.effectiveLabel ?? "Saved profile"} (Unavailable)</option>}
            {row.options.map((option) => <option key={option.id} value={option.id}>{option.label}</option>)}
          </Select>
        )}
      </Field>
    );
  }

  return (
    <div className="space-y-8">
      <section className="space-y-3">
        <h2 className="text-lg font-semibold">Workflow defaults</h2>
        <p className="text-sm text-paper-400">These apply when no model is explicitly chosen. Image Generator and pinned Image Lab runs keep their own selections.</p>
        <div className="grid gap-4 sm:grid-cols-2">
          {workflowDefaultTasks.map((key) => field(key, TASK_NAMES[key]))}
        </div>
      </section>
      <section className="space-y-3">
        <h2 className="text-lg font-semibold">Reference Views</h2>
        <p className="text-sm text-paper-400">The shared model applies to both wardrobe states unless you override a view. If you inherit New Variant, its existing reference-view routing rules apply.</p>
        {field(SHARED_REFERENCE_DEFAULT, "Reference Views default", "Inherit New Variant")}
        {referenceViewAngleIds.map((angle, index) => (
          <fieldset key={angle}>
            <legend className="mb-2 text-sm font-semibold">{ANGLES[index]}</legend>
            <div className="grid gap-3 sm:grid-cols-2">
              {field(referenceDefaultSlot({ angle, wardrobe: "clothed" }), `${ANGLES[index]}, clothed`, "Use reference default")}
              {field(referenceDefaultSlot({ angle, wardrobe: "bare" }), `${ANGLES[index]}, unclothed`, "Use reference default")}
            </div>
          </fieldset>
        ))}
      </section>
    </div>
  );
}
