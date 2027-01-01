import { sql } from "drizzle-orm";
import {
  boolean,
  check,
  doublePrecision,
  integer,
  jsonb,
  pgTable,
  text,
  uniqueIndex,
} from "drizzle-orm/pg-core";
import {
  imageAspectModes,
  imageEditKinds,
  imageIdentityPreservationRatings,
  imageLoraLocatorTypes,
  imageProfileOperations,
  imageProfileTasks,
  imagePromptStrategies,
  imageReferenceArities,
  imageReferenceTransports,
} from "@vesper/image-system/catalog";
import { id, createdAt, updatedAt } from "./columns";

/**
 * The image-model registry. Which Replicate
 * models the app can run is DATA, not a code union: rows here are managed from
 * the admin page at `/settings/image-models`, and the portrait/variant/scene
 * pickers read them. Seeded with six models by migration; seeded rows are
 * ordinary rows (owner ruling 4 — `builtin` marks them for display, it does not
 * gate deletion).
 *
 * The capability columns are filled by a save-time probe of Replicate's model
 * schema, EXCEPT `maxReferences`: no model declares `maxItems` on its array
 * reference input, so the cap is stored and hand-editable rather than derived.
 *
 * The enum-typed columns reuse the contract vocabularies (`imageAspectModes`,
 * `imageReferenceArities`) so the column and the parser can never drift.
 */
export const imageModels = pgTable(
  "image_models",
  {
    id: id(),
    /** Replicate model path, optionally `owner/name:version`. */
    slug: text("slug").notNull(),
    label: text("label").notNull(),
    /** Can run with no reference (its reference input is not in `required`). */
    canGenerate: boolean("can_generate").notNull().default(true),
    /** Has a reference input at all — says nothing about identity preservation. */
    canEdit: boolean("can_edit").notNull().default(false),
    /**
     * The input key references are written to. Differs per model (`image` /
     * `image_input` / `images`) and cannot be assumed from the model family:
     * both Qwen models call it `image` with different arities.
     */
    referenceField: text("reference_field").notNull().default("image"),
    referenceArity: text("reference_arity", { enum: imageReferenceArities }).notNull().default("array"),
    /**
     * How reference bytes reach the model: an uploaded file URL (`file`, the
     * default, and what most wrappers want) or an inlined `data:` URI, which a
     * wrapper that validates the file extension of what it receives needs
     * instead. Not derivable from the schema — a wrapper that rejects an upload
     * says so only by failing a render — see the contract's
     * `imageReferenceTransports`.
     */
    referenceTransport: text("reference_transport", { enum: imageReferenceTransports })
      .notNull()
      .default("file"),
    maxReferences: integer("max_references").notNull().default(1),
    aspectMode: text("aspect_mode", { enum: imageAspectModes }).notNull().default("aspect_ratio"),
    /**
     * Every shape the model offers, verbatim from its schema enum. The render
     * path picks the closest to what a lane wants and crops the rest, so one
     * mechanism serves the 3:4 lanes, Stable Diffusion 3.5 Large (which has no
     * 3:4), and the 1:1 / 3:2 entity lanes alike.
     */
    supportedAspects: jsonb("supported_aspects").notNull().default([]),
    /** Null when the model has no such input (Seedream 4.5, Wan 2.7). */
    outputFormat: text("output_format"),
    /** Per-model payload constants (e.g. `max_images: 1`). */
    extraInput: jsonb("extra_input").notNull().default({}),
    /**
     * The Replicate version whose schema produced the mechanical columns above.
     * Null on every row seeded or probed before this column existed. Exists so the
     * admin card can say a pinned `owner/name:version` slug no longer matches the
     * version the stored bindings were read from — the way a control silently
     * starts being sent to a field that moved between versions.
     */
    probedVersionId: text("probed_version_id"),
    /**
     * REVIEWED, never probed: what this model's "editing" actually does.
     * `canEdit` is true for anything with an image input, which lumps
     * `qwen/qwen-image-edit-2511` (follows an instruction, keeps the face) in with
     * `stability-ai/stable-diffusion-3.5-large` (strength repainting that can hand
     * back a different person). A re-probe must never overwrite these two ratings —
     * a schema cannot tell you whether a face survived.
     */
    editKind: text("edit_kind", { enum: imageEditKinds }).notNull().default("unknown"),
    /** REVIEWED: how well a face survives a render. Gates identity-critical tasks. */
    identityPreservation: text("identity_preservation", { enum: imageIdentityPreservationRatings })
      .notNull()
      .default("unknown"),
    /**
     * Operator-facing caveat shown on the admin card and in pickers, not a failure
     * class. Wan 2.7 is what forced it: its upstream moderation cannot be disabled
     * and has refused ordinary character references, which an operator needs told
     * before choosing the model rather than after a rejected render.
     */
    operatorWarning: text("operator_warning"),
    /**
     * `ImageModelAdvancedCapabilities` (contracts/images/image-model-capabilities.ts):
     * probed optional control bindings, dedicated structural image inputs,
     * provider-input descriptors, output arity, and the known-input-field
     * allowlist for a profile's `providerOverrides`.
     *
     * Written atomically beside `probedVersionId` at probe time; rows probed
     * before a given derivation existed simply lack that section, and the
     * contract parses `{}` into an inert set where no optional control is sent.
     */
    advancedCapabilities: jsonb("advanced_capabilities").notNull().default({}),
    enabled: boolean("enabled").notNull().default(true),
    forPortrait: boolean("for_portrait").notNull().default(false),
    forVariant: boolean("for_variant").notNull().default(false),
    forScene: boolean("for_scene").notNull().default(false),
    forImageGenerator: boolean("for_image_generator").notNull().default(true),
    forImageLab: boolean("for_image_lab").notNull().default(true),
    builtin: boolean("builtin").notNull().default(false),
    sort: integer("sort").notNull().default(0),
    createdAt: createdAt(),
    /**
     * Column only — deliberately absent from `imageModelSchema`. The record crosses
     * to the client as JSON, so carrying a timestamp forces a date-serialization
     * decision (Date vs ISO string vs epoch) that no consumer needs until the admin
     * version card has to show when a model was last probed.
     */
    updatedAt: updatedAt(),
  },
  (t) => [uniqueIndex("image_models_slug_idx").on(t.slug)],
);

/**
 * Per-task profiles beneath a model row. A model row says what Replicate will
 * ACCEPT; a profile
 * says how Vesper should USE it for one job. The same Seedream row is an everyday
 * 2K scene model on one surface and a slow 4K location model on another, and one
 * permanent `extraInput` bag on the parent cannot express that difference — which
 * is the entire reason this table exists rather than more columns up there.
 *
 * A profile may NARROW its model (fewer reference roles, a tighter timeout, fixed
 * controls) but never claim a capability the model lacks. That is enforced in code
 * at resolution time (`profileEligibility`), not by a constraint here, so a
 * reviewed rating downgrade on the parent takes its profiles out of service
 * without a migration.
 *
 * Seeded with 17 rows by migration 0100, each describing what its lane already
 * does; like model rows they are ordinary rows (`builtin` marks them for display,
 * it does not gate deletion). The enum columns reuse the contract vocabularies so
 * column and parser cannot drift.
 */
export const imageModelProfiles = pgTable(
  "image_model_profiles",
  {
    id: id(),
    imageModelId: text("image_model_id")
      .notNull()
      .references(() => imageModels.id, { onDelete: "cascade" }),
    /** Stable machine key, unique within the model (`scene-standard`). Not displayed. */
    key: text("key").notNull(),
    label: text("label").notNull(),
    task: text("task", { enum: imageProfileTasks }).notNull(),
    /** Whether the run starts from text or from an existing image. Checked against
     * the parent's `canGenerate`/`canEdit`. */
    operation: text("operation", { enum: imageProfileOperations }).notNull(),
    /** An enum resolved through a code registry, never free text: a profile row must
     * not be able to introduce prompt logic no test has seen. */
    promptStrategy: text("prompt_strategy", { enum: imagePromptStrategies }).notNull(),
    /** `ImageReferencePolicy` — allowed/required roles and the priority order
     * capacity trimming works down. `{}` parses to the inert empty policy. */
    referencePolicy: jsonb("reference_policy").notNull().default({}),
    /** `ImageControlDefaults` — the normalized controls minus `seed` (a stored seed
     * is a pin, not a default), plus a seed policy. */
    controlDefaults: jsonb("control_defaults").notNull().default({}),
    /** Raw provider keys merged last, validated against the model's probed
     * `knownInputFields`. An escape hatch, not a second configuration system. */
    providerOverrides: jsonb("provider_overrides").notNull().default({}),
    /** Null means "use the env/default prediction budget", which all 17 seeded rows
     * do. A 4K set profile is the case that will want its own. */
    timeoutMs: integer("timeout_ms"),
    enabled: boolean("enabled").notNull().default(true),
    isDefault: boolean("is_default").notNull().default(false),
    builtin: boolean("builtin").notNull().default(false),
    sort: integer("sort").notNull().default(0),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    // The composite unique's LEADING column doubles as the per-model lookup index,
    // so no separate `image_model_profiles_model_idx` is needed (the house ruling
    // recorded on `personas`).
    uniqueIndex("image_model_profiles_model_key_unique").on(t.imageModelId, t.key),
    // At most one GLOBAL default per task. A partial unique index is that guarantee
    // at the storage layer — the same device as `sim_time_jobs_one_active_per_branch`,
    // and bare column names inside sql`` for the same reason: the predicate is
    // written into the index definition, where a bound parameter cannot go.
    uniqueIndex("image_model_profiles_default_per_task").on(t.task).where(sql`is_default and enabled`),
    // 30s–15min, mirroring the contract's bounds. A profile timeout below the
    // shortest real render is a guaranteed failure, and one above the platform's
    // own ceiling is a lie the operator would only discover from a stuck job.
    check(
      "image_model_profiles_timeout_bounds",
      sql`${t.timeoutMs} is null or (${t.timeoutMs} >= 30000 AND ${t.timeoutMs} <= 900000)`,
    ),
  ],
);

/**
 * The curated LoRA library.
 *
 * A LoRA is a weights file the PROVIDER fetches by locator, so a row here is not
 * another control default — it is an address plus the rules that say where that
 * address may be sent. Those rules live on the row rather than on the profiles
 * that name it, because a LoRA is trained against one base model and produces
 * noise on another: compatibility is a fact about the weights, and duplicating it
 * onto every profile is how one of the copies goes stale.
 *
 * The locator carries no credential, which is why there is
 * no token column to leak — private repositories stay out of scope until a
 * secret can live somewhere other than this table.
 *
 * `compatibleVersionIds` empty means "any version of a compatible slug";
 * `compatibleModelSlugs` and `allowedTasks` empty mean NOTHING is compatible,
 * because an unfilled list there is an unfinished row rather than a wildcard
 * (`evaluateImageLoraForRender` is where that asymmetry is decided and explained).
 */
export const imageLoras = pgTable(
  "image_loras",
  {
    id: id(),
    label: text("label").notNull(),
    /** `https_url`, `huggingface_repo` or `civitai_model_version` — the shape `locator` is validated as. */
    locatorType: text("locator_type", { enum: imageLoraLocatorTypes }).notNull(),
    /**
     * A public retrieval address: an HTTPS URL, an `owner/repo` slug, or a bare
     * Civitai model-version id. The id is stored rather than the download URL it
     * builds, so the one place that address is spelled stays in the contract
     * (`resolveImageLoraArtifactLocator`) and no pasted `?token=` reaches the row.
     */
    locator: text("locator").notNull(),
    /** jsonb string arrays — base model slugs, exact provider versions, trigger words. */
    compatibleModelSlugs: jsonb("compatible_model_slugs").notNull().default([]),
    compatibleVersionIds: jsonb("compatible_version_ids").notNull().default([]),
    /**
     * Vesper's curated strength band. `doublePrecision` rather than the `real`
     * used for scores elsewhere in this file because a scale is not a statistic:
     * it travels verbatim into the provider payload and into the control hash, and
     * float4 would hand back 0.8500000238418579 for a stored 0.85 — a recorded
     * configuration that no longer equals the one an operator typed.
     */
    defaultScale: doublePrecision("default_scale").notNull(),
    minimumScale: doublePrecision("minimum_scale").notNull(),
    maximumScale: doublePrecision("maximum_scale").notNull(),
    triggerWords: jsonb("trigger_words").notNull().default([]),
    /** Woven around the compiled prompt before model-dialect preparation. */
    promptPrefix: text("prompt_prefix"),
    promptSuffix: text("prompt_suffix"),
    /** jsonb `ImageProfileTask[]` — the jobs this LoRA may serve. */
    allowedTasks: jsonb("allowed_tasks").notNull().default([]),
    enabled: boolean("enabled").notNull().default(true),
    /** Marks a seeded row for display. Does NOT gate deletion, matching the registry. */
    builtin: boolean("builtin").notNull().default(false),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    // The provider ceiling observed on the live `lora_scale` binding (0–4), restated
    // as storage truth. A row outside it could never render, so it should never be
    // storable; a future model with a wider band relaxes this check and the
    // contract's own rail together.
    check(
      "image_loras_scale_bounds",
      sql`${t.minimumScale} >= 0 AND ${t.minimumScale} <= 4 AND ${t.defaultScale} >= 0 AND ${t.defaultScale} <= 4 AND ${t.maximumScale} >= 0 AND ${t.maximumScale} <= 4`,
    ),
    // An unordered triple is a row whose own default is outside its own range —
    // every render from it would be refused, which is a configuration error worth
    // catching at save time rather than at spend time.
    check(
      "image_loras_scale_order",
      sql`${t.minimumScale} <= ${t.defaultScale} AND ${t.defaultScale} <= ${t.maximumScale}`,
    ),
  ],
);
