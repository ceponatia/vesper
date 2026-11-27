import { z } from "zod";

/**
 * Reviewed and probed capabilities of a registered image model.
 *
 * `image-models.ts` already carries the MECHANICS of calling a model: field
 * names, arity, transport, offered shapes. Those are all derivable from a
 * Replicate schema. This module adds the two kinds of fact that are not:
 *
 * 1. REVIEWED judgments. `canEdit` is true for every model with an image input,
 *    which lumps `qwen/qwen-image-edit-2511` (follows an edit instruction and
 *    keeps the face) in with `stability-ai/stable-diffusion-3.5-large` (strength
 *    repainting that can replace the person the render was preserving).
 *    `editKind` and `identityPreservation` are the human ratings that keep those
 *    apart, and a re-probe must never overwrite them — a schema cannot tell you
 *    whether a face survived.
 * 2. PROBED extras. `advancedCapabilities` records the optional input bindings
 *    (seed, guidance, steps, LoRA, thinking mode …) exactly as ONE version
 *    declared them, so the control mapper can send a normalized control only
 *    when the active version really exposes a field for it, and never has to
 *    guess a field name at render time.
 *
 * Nothing here imports `./image-models`: that module imports THIS one for the
 * reviewed enums, so a back-import would be a circular dependency — a
 * `pnpm lint:cycles` (madge) failure, not just a style problem.
 */

/**
 * What "editing" actually means on a model whose `canEdit` is true.
 *
 * - `none` — has no usable image input; an edit profile on it is invalid.
 * - `instruction_edit` — takes an instruction and the source image and changes
 *   what it was told to change (`qwen/qwen-image-edit-2511`).
 * - `multi_reference_compose` — composes a new image out of several supplied
 *   references (Seedream, Wan 2.7).
 * - `identity_conditioned` — an identity ADAPTER: the reference image conditions
 *   the generation toward one person's face rather than being repainted or
 *   composed (PuLID, InstantID). The prompt still authors the whole picture, so
 *   this is not instruction editing, and the face is the point, so it is not a
 *   remix. Identity is what the mechanism is FOR, which is why it passes the
 *   identity-critical screen that `img2img` fails.
 * - `img2img` — strength-based repainting (`qwen/qwen-image-2512` with its
 *   optional `image` + `strength`, Stable Diffusion 3.5 Large). A deliberate
 *   remix tool: the subject is an input to the noise, not something preserved.
 * - `unknown` — nobody has reviewed this row yet.
 *
 * `unknown` is the column default and is deliberately PERMISSIVE: an
 * operator-added experimental row keeps working exactly as it does today rather
 * than being locked out of its own profiles by a rating nobody has written.
 * Only `none` and `img2img` actually gate anything (see `profileEligibility`).
 */
export const imageEditKinds = [
  "none",
  "instruction_edit",
  "multi_reference_compose",
  "identity_conditioned",
  "img2img",
  "unknown",
] as const;
export const imageEditKindSchema = z.enum(imageEditKinds);
export type ImageEditKind = (typeof imageEditKinds)[number];

/**
 * How well the model holds a person's identity across a render — the reviewed
 * fact that decides whether it may serve variant, scene, and chat-look work.
 *
 * `strong` is a model observed to carry a face through a full scene change
 * (`bytedance/seedream-5-lite`); `weak` is a model that produces a plausible
 * stranger. Like `editKind`, this is a judgment from looking at output, never a
 * schema read, and `unknown` is permissive so an unreviewed row is not silently
 * demoted.
 */
export const imageIdentityPreservationRatings = ["strong", "moderate", "weak", "unknown"] as const;
export const imageIdentityPreservationSchema = z.enum(imageIdentityPreservationRatings);
export type ImageIdentityPreservation = (typeof imageIdentityPreservationRatings)[number];

/**
 * What one supplied reference image is FOR. The render path needs this because
 * reference slots are scarce: a three-reference model handed identity, location,
 * style and object must know which one to drop, and a multi-reference prompt has
 * to name each image's purpose in order.
 *
 * `identity` through `after_example` are roles Vesper's lanes produce or will
 * produce shortly. `mask` through `control` are the STRUCTURAL roles — an image
 * the model is asked to OBEY rather than to draw from
 * ({@link imageControlReferenceRoles}).
 *
 * `edge` was added with the control-role slice. Before it, an edge map was fed
 * under the generic `control` role because this list reserved `pose` and `depth`
 * but nothing edge-shaped, which made the lab's fixture vocabulary and this one
 * disagree about a kind they both name. `control` stays as the genuine catch-all
 * for a structural map that is none of the three — a segmentation mask, a normal
 * map — rather than as `edge`'s alias.
 *
 * `outfit` joined with the lab's controlled recipes, because wardrobe had no
 * honest role: a `style` reference promises to contribute "no subject or
 * object", an `object` reference is an item that appears IN the scene beside
 * the subject, while a wardrobe reference is clothing the subject WEARS. A
 * CONTENT role, not a structural one — the model draws the garment from it
 * rather than obeying it as layout.
 *
 * `reference` is the NEUTRAL content role: an ordinary primary reference that
 * makes no semantic claim at all. The Image Generator's freeform runs use it
 * because forcing an arbitrary admin-chosen image into `identity` or `style`
 * would record a claim nobody made; ordering, not role, is what routes it.
 * It is deliberately not a structural role and carries no planner semantics
 * beyond occupying a numbered primary slot.
 *
 * `body` is a full-body image of a person the render also carries an
 * `identity` reference of, sent for that person's body shape, proportions and
 * height ALONE — never the face, the backdrop or (on a dressed render) the
 * clothing. A separate role rather than an `identity` reference with a
 * qualifying clause, because a dialect's identity lock asks the face, skin
 * tone and apparent age to agree across EVERY identity slot of a subject, and
 * a body image the face is not taken from must stay out of that set by
 * construction. A dialect states whether it can word the role
 * (`ImagePromptDialectDefinition.bindsBodyReferences`); one that cannot never
 * receives it.
 */
export const imageReferenceRoles = [
  "identity",
  "body",
  "location",
  "style",
  "object",
  "outfit",
  "product",
  "before",
  "after_example",
  "reference",
  "mask",
  "pose",
  "depth",
  "edge",
  "control",
] as const;
export const imageReferenceRoleSchema = z.enum(imageReferenceRoles);
export type ImageReferenceRole = (typeof imageReferenceRoles)[number];

/**
 * The roles that carry STRUCTURE the model must obey, as against content it
 * draws from.
 *
 * The distinction is the whole point of the control-role slice, and it is a
 * transport fact rather than a semantic nicety: a structural image may have its
 * own provider input (`additionalImageInputs`), in which case it does not
 * compete for the primary reference field's scarce slots, and it must be named
 * in the prompt as something to FOLLOW rather than something to depict. A depth
 * map ordered as ordinary content produces a render of a grey gradient.
 *
 * Derived nowhere else: `imageLabControlRoles` in `./image-lab.ts` is the lab
 * fixture vocabulary's image over its three kinds, which is a subset of this and
 * must stay a subset — a test asserts it.
 */
export const imageControlReferenceRoles = ["mask", "pose", "depth", "edge", "control"] as const satisfies
  readonly ImageReferenceRole[];
export type ImageControlReferenceRole = (typeof imageControlReferenceRoles)[number];

/** Whether this role carries structure to obey rather than content to draw from. */
export function isImageControlReferenceRole(role: ImageReferenceRole): role is ImageControlReferenceRole {
  return imageControlReferenceRoles.some((controlRole) => controlRole === role);
}

/**
 * The primitive type of one optional input, as its OpenAPI schema declares it.
 * Kept because `integer` and `number` are not interchangeable at the provider:
 * sending `28.0` where a model declared `num_inference_steps` as an integer is a
 * validation failure, not a rounding.
 */
export const imageInputBindingTypes = ["string", "integer", "number", "boolean", "enum"] as const;
export const imageInputBindingTypeSchema = z.enum(imageInputBindingTypes);
export type ImageInputBindingType = (typeof imageInputBindingTypes)[number];

/**
 * Whether a binding carries one value or a list — used for extra image inputs
 * and for model output.
 *
 * This mirrors `imageReferenceArities` in `./image-models.ts` rather than
 * importing it, because that module imports the reviewed enums from this one and
 * the back-import would be a cycle. The values are identical on purpose: an
 * `additionalImageInputs` entry and the primary reference column describe the
 * same provider fact about a different field.
 */
export const imageBindingArities = ["single", "array"] as const;
export const imageBindingAritySchema = z.enum(imageBindingArities);
export type ImageBindingArity = (typeof imageBindingArities)[number];

/**
 * One optional non-image input, recorded verbatim from the version that declared
 * it. `field` is the provider's own key — `cfg` on one model and `guidance` on
 * another — which is exactly why the normalized control names live apart from
 * it: the probe resolves the alias once, and the render path never pattern-matches
 * a field name.
 *
 * `minimum`/`maximum`/`enumValues` are optional because plenty of Replicate
 * schemas state their range only in prose. Absent means "the provider did not
 * declare one", never "unbounded" — an out-of-range profile value is rejected at
 * save time rather than clamped into something the operator did not ask for.
 *
 * `arity` is ABSENT for every binding that is not the LoRA pair, and absent
 * means `single` — the reading every stored capability record without the
 * column already means, and the only reading `bindingAccepts`'s generic
 * scalar transport can send. Only the probe's `loraWeights`/`loraScale`
 * derivation ever writes `"array"`, for a version whose `-base-lora` endpoint
 * declares `lora_weights`/`lora_scales` as singleton-list inputs
 * (FLUX.2 klein) rather than the two scalar fields Qwen's edit endpoints
 * declare. `type` still names the ELEMENT type in that case — `string` for
 * weights, `number` for scale — never a new "array of X" primitive, so the
 * rest of this contract (`bindingAccepts`, range checks) keeps judging one
 * value per field and the mapper decides whether to wrap it.
 */
export const imageInputBindingSchema = z.object({
  field: z.string().min(1),
  type: imageInputBindingTypeSchema,
  arity: imageBindingAritySchema.optional(),
  required: z.boolean().optional(),
  minimum: z.number().optional(),
  maximum: z.number().optional(),
  enumValues: z.array(z.string()).optional(),
});
export type ImageInputBinding = z.infer<typeof imageInputBindingSchema>;

/**
 * The one shared reading of what makes a LoRA weights/scale pair usable — a
 * fact this module owns because {@link imageInputBindingSchema} is where
 * `arity` and the element `type` are defined, and because
 * the image-system Replicate transport (the probe) and the image-system model adapters (the
 * `lora` feature) both already depend on this package without depending on
 * each other.
 *
 * Four callers consult this and must never grow a second, divergent
 * definition: the control mapper (`image-control-mapping.ts`, deciding
 * whether to wrap a resolved LoRA's values in singleton arrays), the
 * final-wire invariant (`render-kernel/compile-profile-plan.ts`, deciding
 * what a correctly-sent payload looks like), the library's mechanical
 * compatibility check (`loras/image-loras.ts`'s `unreachable_configuration`
 * branch), and `loraFeature()` in the image-system model adapters.
 *
 * A pair is usable in exactly two shapes, and nothing else:
 *
 * - **scalar** — both bindings absent-or-`"single"` arity, `loraWeights.type
 *   === "string"`, `loraScale.type === "number"`. This is every LoRA-bound
 *   row that exists today (Qwen's edit endpoints), and every row saved
 *   before `arity` existed reads back exactly this shape.
 * - **array** — both bindings `arity: "array"`, same two element types. This
 *   is what a FLUX.2 klein `-base-lora` endpoint's singleton
 *   `lora_weights`/`lora_scales` lists probe to.
 *
 * Anything else — one side missing, the two sides disagreeing on arity, or
 * either side's element type wrong — is not a pair this contract can send,
 * and the caller must treat the LoRA as unbound rather than sending half of
 * it or guessing which shape was meant.
 */
export interface ImageLoraBindingPair {
  /** `"single"` sends the resolved locator/scale verbatim; `"array"` wraps each in a one-element list. */
  shape: ImageBindingArity;
  weights: ImageInputBinding;
  scale: ImageInputBinding;
}

export function resolveImageLoraBindingPair(
  // `| null` alongside `| undefined` because the probe's own per-field
  // readers (`stringBinding`, `numericBinding`, an array-element reader) each
  // return `ImageInputBinding | null` for "this field is not that binding" —
  // accepting both means every caller can pass its binding lookup straight
  // through instead of normalizing `null` to `undefined` first.
  weights: ImageInputBinding | null | undefined,
  scale: ImageInputBinding | null | undefined,
): ImageLoraBindingPair | null {
  if (!weights || !scale) return null;
  if (weights.type !== "string" || scale.type !== "number") return null;
  const weightsArity: ImageBindingArity = weights.arity ?? "single";
  const scaleArity: ImageBindingArity = scale.arity ?? "single";
  if (weightsArity !== scaleArity) return null;
  return { shape: weightsArity, weights, scale };
}

/**
 * One image-like input beyond the primary reference field. `required` is NOT
 * optional here: whether the model refuses to run without this image is the
 * single fact that decides if a profile using it can exist at all, so a probe
 * that cannot determine it must say so explicitly rather than defaulting.
 */
export const imageUriBindingSchema = z.object({
  field: z.string().min(1),
  arity: imageBindingAritySchema,
  required: z.boolean(),
  maxItems: z.number().int().positive().optional(),
  /** Extensions/media types the binding accepts, when declared. Masks and control
   * images are not necessarily WebP like Vesper's stored assets. */
  acceptedFormats: z.array(z.string()).optional(),
});
export type ImageUriBinding = z.infer<typeof imageUriBindingSchema>;

/**
 * Where the prompt goes and how long it may be. Optional as a whole because a
 * model that declares no prompt field at all is conceivable (a pure upscaler),
 * and because the limits are frequently unparseable prose — `fitPromptToModel`
 * needs to know the difference between "no limit was declared" and "the limit is
 * huge", and only an absent value says the first.
 */
export const imagePromptBindingSchema = z.object({
  field: z.string().min(1),
  /** Hard provider ceiling. Exceeding it is a provider error, so mandatory prompt
   * segments failing to fit is `image_model.prompt_too_long_required`. */
  maxChars: z.number().int().positive().optional(),
  /** Where quality starts degrading, per model documentation. Advisory only. */
  recommendedChars: z.number().int().positive().optional(),
});
export type ImagePromptBinding = z.infer<typeof imagePromptBindingSchema>;

/**
 * The fifteen normalized control slots, each either absent (this version does
 * not expose the control) or bound to a concrete provider field.
 *
 * Named slots rather than a free `Record<string, ImageInputBinding>` because the
 * point of the layer is that alias discovery happens ONCE, in the probe: a
 * render-time mapper that searched a bag for something guidance-shaped would
 * reintroduce exactly the guessing this contract removes. Adding a sixteenth
 * control is a deliberate edit here plus a probe rule, which is the intended cost.
 */
export const imageModelControlBindingsSchema = z.object({
  seed: imageInputBindingSchema.optional(),
  negativePrompt: imageInputBindingSchema.optional(),
  guidance: imageInputBindingSchema.optional(),
  steps: imageInputBindingSchema.optional(),
  editStrength: imageInputBindingSchema.optional(),
  outputCount: imageInputBindingSchema.optional(),
  coherentSet: imageInputBindingSchema.optional(),
  sequentialMode: imageInputBindingSchema.optional(),
  thinkingMode: imageInputBindingSchema.optional(),
  /**
   * The accelerated sampling path several wrappers default ON — a real quality
   * trade, not a performance detail, which is why it earns a slot rather than
   * staying a raw provider override. Vesper's reviewed policy turns it off for
   * identity-critical production work; the bench needs to be able to turn it
   * back on to see what the endpoint does at its own default.
   */
  fastMode: imageInputBindingSchema.optional(),
  customWidth: imageInputBindingSchema.optional(),
  customHeight: imageInputBindingSchema.optional(),
  resolutionTier: imageInputBindingSchema.optional(),
  loraWeights: imageInputBindingSchema.optional(),
  loraScale: imageInputBindingSchema.optional(),
});
export type ImageModelControlBindings = z.infer<typeof imageModelControlBindingsSchema>;

/** An extra image input plus what Vesper should feed it. */
export const imageAdditionalImageInputSchema = z.object({
  roleHint: imageReferenceRoleSchema,
  binding: imageUriBindingSchema,
});
export type ImageAdditionalImageInput = z.infer<typeof imageAdditionalImageInputSchema>;

/**
 * The primitive shape of one declared provider input, as a DESCRIPTOR rather
 * than a binding. A SEPARATE vocabulary from {@link imageInputBindingTypes} on
 * purpose: widening the binding enum would change what `bindingAccepts` must
 * exhaustively handle, and descriptors describe fields the binding layer never
 * sends — URI inputs, plain arrays, and shapes the probe could not parse.
 */
export const imageProviderInputTypes = [
  "string",
  "integer",
  "number",
  "boolean",
  "enum",
  "uri",
  "array",
  "unknown",
] as const;
export type ImageProviderInputType = (typeof imageProviderInputTypes)[number];

/**
 * One declared input of a probed version, recorded as metadata about what the
 * provider offers — never a second normalized-control system. Nothing maps a
 * descriptor into `ImageRenderControls`; the Image Generator reads the list to
 * build its advanced-input form, and `reserved` marks the fields the render
 * path already owns (prompt, primary reference, aspect key, control bindings,
 * dedicated image inputs, pinned extras) so an advanced value can never
 * collide with what the payload builder writes.
 */
export const imageProviderInputDescriptorSchema = z.object({
  field: z.string().min(1),
  type: z.enum(imageProviderInputTypes),
  required: z.boolean(),
  /** JSON-safe provider default, when the schema declares one. */
  default: z.unknown().optional(),
  enumValues: z.array(z.string()).optional(),
  minimum: z.number().optional(),
  maximum: z.number().optional(),
  description: z.string().max(500).optional(),
  /** Claimed by prompt/reference/aspect/control/dedicated/extraInput/render plumbing. */
  reserved: z.boolean(),
});
export type ImageProviderInputDescriptor = z.infer<typeof imageProviderInputDescriptorSchema>;

/**
 * What comes back. `supportsMultiple` is separate from `arity` because several
 * models return a one-element array and only produce more when an output-count
 * or image-set control is set — the single-image wrapper has to know that
 * asking for one is possible, not just that the response is a list.
 */
export const imageModelOutputCapabilitySchema = z.object({
  arity: imageBindingAritySchema,
  supportsMultiple: z.boolean(),
});
export type ImageModelOutputCapability = z.infer<typeof imageModelOutputCapabilitySchema>;

/**
 * Version-specific provider data for one model row, replaced atomically when the
 * active version changes.
 *
 * EVERY branch is optional or defaulted so that `{}` — what the migration writes
 * on all six seeded rows, and what a row created before the column existed reads
 * back as — parses to a valid, inert value. That inertness is the slice-1
 * contract: the probe does not derive control aliases until slice 4/5, so an
 * empty capability set must mean "no optional control is sent", which is exactly
 * what every lane does today.
 *
 * Each default is a THUNK. Zod 4's `.default()` hands back the value it was given
 * without re-parsing or cloning it, so a literal `[]` here would be the same array
 * instance on every parsed row and a probe pushing one field name onto
 * `knownInputFields` would rewrite all six models' allowlists at once.
 */
export const imageModelAdvancedCapabilitiesSchema = z.object({
  prompt: imagePromptBindingSchema.optional(),
  controls: imageModelControlBindingsSchema.default((): ImageModelControlBindings => ({})),
  /**
   * A control role's OWN provider input, where a version declares one. Read at
   * render time by `controlReferenceTransport`: an entry here routes that role
   * off the primary reference array and onto its own field. Empty on every model
   * Vesper runs today, so every control currently rides the numbered references
   * — which is how Qwen Image Edit 2511 takes a pose or depth map.
   */
  additionalImageInputs: z.array(imageAdditionalImageInputSchema).default((): ImageAdditionalImageInput[] => []),
  /**
   * Assumed single until a probe says otherwise: every current lane consumes one
   * image, so defaulting to `array` would advertise a set path that no seeded row
   * has been verified to support.
   */
  output: imageModelOutputCapabilitySchema.default(
    (): ImageModelOutputCapability => ({ arity: "single", supportsMultiple: false }),
  ),
  /**
   * Every input key the active version declares — the allowlist a profile's
   * `providerOverrides` is validated against. Empty means the probe has recorded
   * nothing, so override validation must fail CLOSED (reject every key) rather
   * than read emptiness as permission. Slice 1 rejects nothing in practice: all
   * seeded profiles carry `providerOverrides = {}`.
   */
  knownInputFields: z.array(z.string()).default((): string[] => []),
  /**
   * One descriptor per declared input, sorted by field name by the probe.
   * Metadata for the Image Generator's advanced-input form; empty on every row
   * probed before the derivation existed, which is inert — the form simply
   * offers no advanced fields until somebody re-probes the row.
   */
  providerInputs: z.array(imageProviderInputDescriptorSchema).default((): ImageProviderInputDescriptor[] => []),
});
export type ImageModelAdvancedCapabilities = z.infer<typeof imageModelAdvancedCapabilitiesSchema>;

/**
 * The inert capability set: no prompt binding, no controls, no extra images, one
 * output, nothing known — identical to what the schema builds from `{}`.
 *
 * A function, not a shared constant, for the reason given above: it is the row
 * default on `imageModelSchema.advancedCapabilities`, and zod hands a default
 * straight through, so every row must get its own copy.
 */
export function emptyImageModelAdvancedCapabilities(): ImageModelAdvancedCapabilities {
  return {
    controls: {},
    additionalImageInputs: [],
    output: { arity: "single", supportsMultiple: false },
    knownInputFields: [],
    providerInputs: [],
  };
}
