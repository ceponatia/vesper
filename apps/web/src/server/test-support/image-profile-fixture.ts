import {
  imageModelProfileSchema,
  imageModelSchema,
  type ImageModel,
  type ImageProfileTask,
  type ResolvedImageProfile,
} from "@vesper/image-system";
import { CIVITAI_QWEN_IMAGE_21_SLUG, type ImagePromptStrategy } from "@vesper/image-system/catalog";
import { INTIMATE_SCENE_LORA_MODEL_SLUG } from "@/contracts/images/intimate-scene-lora";

/**
 * One resolved image profile for a lane test, pinned to exactly the
 * (slug, task, key) triple a prompt binding row is resolved by — so a test
 * chooses whether its lane compiles (a seeded slug) or answers `unbound` (a
 * `test-only/…` slug) by the slug alone.
 *
 * The model can both generate and edit and takes up to three array references
 * on `image`, which is what lets reference planning actually move or drop a
 * reference. The operation and strategy follow the task unless overridden:
 * a portrait is text-to-image, every other character task is an instruction
 * edit. The reference policy is the one field a caller varies.
 */
export function resolvedImageProfileFixture(over: {
  readonly slug: string;
  readonly task: ImageProfileTask;
  readonly key: string;
  readonly operation?: "generate" | "edit";
  readonly promptStrategy?: ImagePromptStrategy;
  readonly referencePolicy?: unknown;
}): ResolvedImageProfile {
  const operation = over.operation ?? (over.task === "portrait" ? "generate" : "edit");
  const model = imageModelSchema.parse({
    id: `mdl-${over.slug.replaceAll("/", "-")}`,
    slug: over.slug,
    label: `Fixture ${over.slug}`,
    canGenerate: true,
    canEdit: true,
    referenceField: "image",
    referenceArity: "array",
    maxReferences: 3,
    supportedAspects: ["3:4"],
  });
  const profile = imageModelProfileSchema.parse({
    id: `prf-${over.key}`,
    imageModelId: model.id,
    key: over.key,
    label: over.key,
    task: over.task,
    operation,
    promptStrategy: over.promptStrategy ?? (operation === "generate" ? "text_to_image_description" : "instruction_edit"),
    ...(over.referencePolicy === undefined ? {} : { referencePolicy: over.referencePolicy }),
  });
  return { model, profile };
}

/** The Civitai Qwen Image 2.1 variant profile used by both reference and variant paths. */
export function qwen21VariantProfileFixture(): ResolvedImageProfile {
  return {
    model: imageModelSchema.parse({
      id: "imgmdlcivqwen21aaaaaaaa",
      slug: CIVITAI_QWEN_IMAGE_21_SLUG,
      label: "Qwen Image 2.1 (Civitai)",
      canGenerate: true,
      canEdit: true,
      editKind: "multi_reference_compose",
      identityPreservation: "strong",
      referenceField: "images",
      referenceArity: "array",
      maxReferences: 10,
      probedVersionId: "3352534",
    }),
    profile: imageModelProfileSchema.parse({
      id: "imgprfqwen21variantaaaa",
      imageModelId: "imgmdlcivqwen21aaaaaaaa",
      key: "variant-standard",
      label: "Variant Standard",
      task: "variant",
      operation: "edit",
      promptStrategy: "instruction_edit",
    }),
  };
}

export const QWEN_2511_FIXTURE_VERSION = "a0670a7f47d5975347c105b6ce71456c4377d511993975988127dee03ca6c729";

/**
 * The registered Qwen 2511 model that resolves LoRA, not a copy of the selected
 * lane's profile. The optional full provider shape is needed by the scene
 * transport suite's aspect and known-input declarations.
 */
export function registeredQwen2511ModelFixture({
  fullProviderShape = false,
  overrides = {},
}: { fullProviderShape?: boolean; overrides?: Partial<ImageModel> } = {}): ImageModel {
  return imageModelSchema.parse({
    id: "imgmdlqwen2511aaaaaaaaaa",
    slug: INTIMATE_SCENE_LORA_MODEL_SLUG,
    label: "Qwen Image Edit 2511",
    canGenerate: false,
    canEdit: true,
    editKind: "instruction_edit",
    identityPreservation: "strong",
    referenceField: "image",
    referenceArity: "array",
    maxReferences: 3,
    ...(fullProviderShape ? { supportedAspects: ["1:1", "3:4", "16:9"] } : {}),
    probedVersionId: QWEN_2511_FIXTURE_VERSION,
    advancedCapabilities: {
      controls: {
        loraWeights: { field: "lora_weights", type: "string" },
        loraScale: { field: "lora_scale", type: "number", minimum: 0, maximum: 4 },
      },
      ...(fullProviderShape ? { knownInputFields: ["prompt", "image", "lora_weights", "lora_scale"] } : {}),
    },
    ...overrides,
  });
}
