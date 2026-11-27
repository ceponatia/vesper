import { z } from "zod";
import { CIVITAI_FLUX2_KLEIN4B_SLUG, CIVITAI_QWEN_IMAGE_21_SLUG } from "@vesper/image-system/catalog";
import { imageCatalogModelSchema } from "./image-model-catalog";

export const imageRegistrationProviders = ["replicate", "civitai", "wiro"] as const;
export type ImageRegistrationProvider = (typeof imageRegistrationProviders)[number];

export const civitaiRegistrationChoices = [
  { id: CIVITAI_FLUX2_KLEIN4B_SLUG, label: "FLUX.2 Klein 4B" },
  { id: CIVITAI_QWEN_IMAGE_21_SLUG, label: "Qwen Image 2.1" },
] as const;

export const imageRegistrationWorkflows = ["generator", "pinnedLab"] as const;
export type ImageRegistrationWorkflow = (typeof imageRegistrationWorkflows)[number];
export const registrationWorkflowLabels: Record<ImageRegistrationWorkflow, string> = {
  generator: "Image Generator",
  pinnedLab: "Image Lab · pinned experiments",
};

export const imageRegistrationRequestSchema = z.discriminatedUnion("action", [
  z.object({
    action: z.literal("inspect"),
    provider: z.enum(imageRegistrationProviders),
    identifier: z.string().trim().min(1).max(200),
  }).strict(),
  z.object({
    action: z.literal("register"),
    provider: z.enum(imageRegistrationProviders),
    identifier: z.string().trim().min(1).max(200),
    expectedSlug: z.string().min(1).max(210),
    expectedVersionId: z.string().min(1).max(200).nullable(),
    label: z.string().trim().min(1).max(120).optional(),
    workflows: z.array(z.enum(imageRegistrationWorkflows)).min(1).max(imageRegistrationWorkflows.length),
  }).strict(),
]);

export type ImageRegistrationRequest = z.infer<typeof imageRegistrationRequestSchema>;

export const imageRegistrationPreviewSchema = z.object({
  slug: z.string(),
  label: z.string(),
  versionId: z.string().nullable(),
  canGenerate: z.boolean(),
  canEdit: z.boolean(),
  workflows: z.array(z.enum(imageRegistrationWorkflows)),
});
export type ImageRegistrationPreview = z.infer<typeof imageRegistrationPreviewSchema>;

export const imageRegistrationResponseSchema = z.object({ candidate: imageRegistrationPreviewSchema });
export const imageRegisteredModelSchema = z.object({ model: imageCatalogModelSchema });
