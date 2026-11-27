import { z } from "zod";
import { allReferenceViews, type ReferenceView } from "./reference-views";

export const REFERENCE_MODEL_SLUG = "wiro/bytedance/seedream-5-5-uncensored-advanced";
export const INITIAL_REFERENCE_PROFILE = `${REFERENCE_MODEL_SLUG}:variant-standard`;
export const SHARED_REFERENCE_DEFAULT = "reference" as const;

export const workflowDefaultTasks = ["portrait", "variant", "scene", "item", "location", "chat_look", "chat_place"] as const;
export type WorkflowDefaultTask = (typeof workflowDefaultTasks)[number];
export type ReferenceDefaultSlot = `reference:${ReferenceView["angle"]}:${ReferenceView["wardrobe"]}`;

export function referenceDefaultSlot(view: ReferenceView): ReferenceDefaultSlot {
  return `reference:${view.angle}:${view.wardrobe}`;
}

export const referenceDefaultSlots = allReferenceViews().map(referenceDefaultSlot);
const keys = [...workflowDefaultTasks, SHARED_REFERENCE_DEFAULT, ...referenceDefaultSlots];
export const imageWorkflowDefaultUpdateSchema = z.strictObject({
  key: z.enum(keys),
  profileId: z.string().min(1).max(256).nullable(),
});

const optionSchema = z.object({ id: z.string(), label: z.string() });
export const imageWorkflowDefaultsSchema = z.object({
  defaults: z.array(z.object({
    key: z.enum(keys),
    selection: z.string().nullable(),
    effectiveLabel: z.string().nullable(),
    problem: z.string().nullable(),
    options: z.array(optionSchema),
  })),
});
