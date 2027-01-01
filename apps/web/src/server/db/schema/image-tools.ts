import { foreignKey, index, jsonb, pgTable, text, timestamp } from "drizzle-orm/pg-core";
import {
  imageLabControlKinds,
  imageLabExperimentKinds,
  imageLabExperimentStatuses,
  imageLabModes,
  imageLabVerdicts,
} from "@vesper/image-system/lab";
import { imageGeneratorRunStatuses } from "@/contracts/images/image-generator";
import { users } from "./accounts";
import { characters } from "./library";
import { characterChats } from "./chat";
import { images } from "./image-assets";
import { id, createdAt } from "./columns";

/**
 * One Advanced Image Lab experiment — a single deliberate admin render with every
 * input, setting, and outcome written down.
 *
 * The row exists because the questions the lab asks cannot be answered by any
 * provider schema — "does this model honour a pose skeleton?" is settled by
 * looking at one image — and an answer is worthless unless what produced it is
 * recoverable months later. So the requested AND executed version, the final
 * prompt as sent, the ordered inputs, and the settings overlay are all stored
 * verbatim rather than re-derived from a profile that will have moved on.
 *
 * Nothing here touches an ordinary lane. A baseline re-runs a lane's own
 * configuration but saves its render as a hidden `lab_output`, so lab activity
 * can never put a player-visible variant or scene in the Gallery.
 *
 * FK choices follow the trial tables: the owner CASCADES (an account's lab
 * evidence goes with the account), while character, chat, and both image
 * pointers are SET NULL — a deleted subject makes an experiment incomplete, not
 * invalid, and losing the record of a paid render because its source portrait
 * was tidied up would destroy the only evidence a verdict rests on. `profileId`
 * is a plain id SNAPSHOT with no FK, for the same reason the trial cell spec
 * stores one: deleting a profile must not erase what a finished baseline says it
 * ran.
 *
 * The enum-typed columns reuse the contract vocabularies
 * (`contracts/images/image-lab.ts`) so the column and the parser cannot drift.
 * `failure_code` is deliberately NOT enum-typed: it carries codes from two
 * vocabularies (`imageLabFailureCodes` and the render-failure classifier), and
 * freezing their union in the column would make adding a classifier code a
 * migration.
 */
export const imageLabExperiments = pgTable(
  "image_lab_experiments",
  {
    id: id(),
    ownerId: text("owner_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    kind: text("kind", { enum: imageLabExperimentKinds }).notNull(),
    /** Null on Stage 0: a probe declares no identity/composition bias. */
    mode: text("mode", { enum: imageLabModes }),
    characterId: text("character_id").references(() => characters.id, { onDelete: "set null" }),
    chatId: text("chat_id").references(() => characterChats.id, { onDelete: "set null" }),

    modelSlug: text("model_slug").notNull(),
    /** The pinned version the run ASKED for; null until the run starts. */
    requestedVersionId: text("requested_version_id"),
    /** The version the provider echoed back. A disagreement with the requested one
     * is how an unannounced provider-side bump becomes visible instead of silent. */
    executedVersionId: text("executed_version_id"),
    /** Resolved profile id — baselines only. Snapshot, no FK (see above). */
    profileId: text("profile_id"),

    /** What the admin typed. */
    instruction: text("instruction").notNull().default(""),
    /** What was actually sent, recorded by the runner. */
    finalPrompt: text("final_prompt"),

    /** Ordered `imageLabInputSchema` list (contracts/images/image-lab.ts). */
    inputs: jsonb("inputs").notNull().default([]),
    controlImageId: text("control_image_id").references(() => images.id, { onDelete: "set null" }),
    controlKind: text("control_kind", { enum: imageLabControlKinds }),

    /** `imageLabSettingsSchema`: the normalized control overlay plus the raw
     * provider-shaped bag merged last. */
    settings: jsonb("settings").notNull().default({}),
    resultImageId: text("result_image_id").references(() => images.id, { onDelete: "set null" }),

    status: text("status", { enum: imageLabExperimentStatuses }).notNull().default("pending"),
    failureCode: text("failure_code"),
    /**
     * The reviewing admin's ruling — the kinds that ask a question, in the
     * vocabulary their kind offers (`imageLabVerdictOptions`). One column across
     * both vocabularies: an experiment records exactly one ruling whatever kind
     * it is. The column is plain `text` (drizzle's `{ enum }` is a TypeScript
     * refinement, not a check constraint), so a widened vocabulary is a code
     * change and never a migration.
     */
    verdict: text("verdict", { enum: imageLabVerdicts }),
    verdictNote: text("verdict_note"),

    predictionId: text("prediction_id"),
    /** Private Civitai receipt and recovery claim; never projected into Lab responses. */
    civitaiCheckpoint: jsonb("civitai_checkpoint"),
    createdAt: createdAt(),
    startedAt: timestamp("started_at", { withTimezone: true }),
    finishedAt: timestamp("finished_at", { withTimezone: true }),
    meta: jsonb("meta").notNull().default({}),
  },
  (t) => [
    // The lab page's only listing query: this owner's experiments, newest first.
    // Its LEADING column doubles as the per-owner lookup index (the house ruling
    // recorded on `personas`).
    index("image_lab_experiments_owner_created_idx").on(t.ownerId, t.createdAt),
  ],
);

/**
 * One Image Generator run — a single immutable raw prompt/model attempt on the
 * admin bench. The
 * Generator is a separate surface from the Advanced Image Lab: no experiment
 * kind, no verdict, no fixture rules — one row is one paid attempt whose
 * prompt, ordered inputs, controls, advanced provider values, and outcome are
 * stored verbatim. Variants create NEW rows via `source_run_id`; nothing
 * mutates or reruns a settled row.
 *
 * FK policy follows the evidence-table ruling: the owner CASCADES (an
 * account's bench evidence goes with the account); the self pointer and the
 * output pointer are SET NULL (a deleted original makes a variant's lineage
 * incomplete, not invalid); the slug and both version columns are SNAPSHOTS
 * with no FK, so deleting a registry row cannot erase what a finished run says
 * it executed.
 *
 * `failure_code` is deliberately NOT enum-typed: it carries the dotted
 * `image_generator.*` codes plus verbatim shared-layer codes (`image_profile.*`,
 * `image_lora.*`), and freezing that union in the column would make a
 * shared-layer code a migration.
 */
export const imageGeneratorRuns = pgTable(
  "image_generator_runs",
  {
    id: id(),
    ownerId: text("owner_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    status: text("status", { enum: imageGeneratorRunStatuses }).notNull().default("pending"),
    /** Registry snapshot at create; re-resolved by exact slug at run time. */
    modelSlug: text("model_slug").notNull(),
    /** The pinned version the run ASKED for; written by the runner before spend. */
    requestedVersionId: text("requested_version_id"),
    /** The version the provider echoed back — how an unannounced bump becomes visible. */
    executedVersionId: text("executed_version_id"),
    /** The admin's whole positive prompt, verbatim. */
    prompt: text("prompt").notNull(),
    /** What was actually sent, recorded by the runner before the provider call. */
    finalPrompt: text("final_prompt"),
    /** `imageGeneratorRunInputsSchema` (contracts/images/image-generator.ts). */
    inputs: jsonb("inputs").notNull().default({}),
    /** `imageGeneratorControlsSchema` — the normalized per-run control overlay. */
    controls: jsonb("controls").notNull().default({}),
    /** `imageGeneratorProviderInputsSchema` — raw advanced provider values. */
    providerInputs: jsonb("provider_inputs").notNull().default({}),
    resultImageId: text("result_image_id").references(() => images.id, { onDelete: "set null" }),
    failureCode: text("failure_code"),
    /** Truncated provider/classifier detail beside the code. */
    error: text("error"),
    predictionId: text("prediction_id"),
    /** Duplicate/variant lineage — self FK, declared in the table config below. */
    sourceRunId: text("source_run_id"),
    /** `{ attempt?, outcome?, renderFailure? … }` — per-run records, not queryable facts. */
    meta: jsonb("meta").notNull().default({}),
    createdAt: createdAt(),
    startedAt: timestamp("started_at", { withTimezone: true }),
    finishedAt: timestamp("finished_at", { withTimezone: true }),
  },
  (t) => [
    // The self FK lives here because a column cannot reference its own table
    // inline; named short like the trial tables' explicit FKs.
    foreignKey({
      name: "image_generator_runs_source_run_fk",
      columns: [t.sourceRunId],
      foreignColumns: [t.id],
    }).onDelete("set null"),
    // The page's only listing query: this owner's runs, newest first. Its
    // LEADING column doubles as the per-owner lookup index (the house ruling
    // recorded on `personas`).
    index("image_generator_runs_owner_created_idx").on(t.ownerId, t.createdAt),
  ],
);
