import { sql } from "drizzle-orm";
import {
  boolean,
  check,
  foreignKey,
  index,
  integer,
  jsonb,
  pgTable,
  real,
  text,
  timestamp,
  uniqueIndex,
} from "drizzle-orm/pg-core";
import { identityLoraBindingStates } from "@vesper/image-system/catalog";
import {
  identityReferenceStrategies,
  imageIdentityCropMethods,
  imageIdentityPackStatuses,
  trialCellStatuses,
  trialRunStatuses,
  trialVerdicts,
} from "@vesper/image-system/identity";
import { users } from "./accounts";
import { characters } from "./library";
import { images } from "./image-assets";
import { imageLoras } from "./image-catalog";
import { id, createdAt, updatedAt } from "./columns";

/**
 * A character's identity pack — the face crop and measurements every later render
 * reuses so the same person comes back.
 *
 * The pack is a TABLE, not `images.meta`, because four things need relational
 * ownership that a metadata blob cannot give: which revision is current,
 * compare-and-set promotion under concurrency, revision history, and lifecycle
 * cleanup. The row is authoritative; the hidden crop's `images.meta` is
 * diagnostic provenance only and must never be used to DISCOVER the current crop.
 *
 * **Revisions are rows.** A detector result, a heuristic crop, a manual
 * correction and a retry are distinct claims about the same character, so each
 * gets its own row: corrections stay auditable, supersession is deterministic,
 * failure evidence survives (a terminal failure is never reset in place — the
 * retry is a NEW revision), and cleanup can tell a current asset from an obsolete
 * one. Exactly one row per character may carry `current`, enforced below by a
 * partial unique index rather than by application discipline. "Current" means
 * *the authoritative state for the canonical source* — it may be `ready`,
 * `pending`, `unusable` or `failed`.
 *
 * Both image pointers are `set null` safety nets, not the integrity story: a pack
 * whose source id went null is immediately unusable (`source_missing`) and may not
 * keep serving a crop just because the hidden file still exists. Deleting the
 * character deletes the pack outright — this is operational data, and it does not
 * inherit the Gallery-retention exception that keeps user-visible images.
 */
export const imageIdentityPacks = pgTable(
  "image_identity_packs",
  {
    id: id(),
    characterId: text("character_id")
      .notNull()
      .references(() => characters.id, { onDelete: "cascade" }),
    /** 1-based, monotonic per character. A retry or manual fix takes the next number. */
    revision: integer("revision").notNull(),
    current: boolean("current").notNull().default(false),
    status: text("status", { enum: imageIdentityPackStatuses }).notNull().default("pending"),
    /** The canonical portrait this revision was derived from. */
    sourceImageId: text("source_image_id").references(() => images.id, { onDelete: "set null" }),
    /**
     * SHA-256 over the STORED normalized webp bytes, not the upload. A byte-level
     * change invalidates the pack even when the new portrait looks identical: the
     * system must never claim a crop was derived from bytes it did not read.
     */
    sourceContentHash: text("source_content_hash").notNull(),
    sourceWidth: integer("source_width").notNull(),
    sourceHeight: integer("source_height").notNull(),
    /** Serialized-contract version — changes require an upcaster or a regenerated pack. */
    schemaVersion: integer("schema_version").notNull(),
    /** Normalization / detector interpretation / crop geometry / encoding. A change here
     * needs a new revision (new crop bytes). */
    derivationVersion: text("derivation_version").notNull(),
    /** Thresholds only. A policy change RE-EVALUATES the stored measurements; it never
     * makes the crop bytes stale. */
    policyVersion: text("policy_version").notNull(),
    /** Null until a revision has actually produced a crop (a `pending` or failed row). */
    method: text("method", { enum: imageIdentityCropMethods }),
    detectorVersion: text("detector_version"),
    /** Detector confidence in the chosen face, null for heuristic and manual crops. */
    confidence: real("confidence"),
    faceCropImageId: text("face_crop_image_id").references(() => images.id, { onDelete: "set null" }),
    /** `SourcePixelCrop | null` (contracts/images/identity-pack.ts) — integer source pixels
     * in the stored orientation. Clients may send normalized coordinates; the server
     * resolves and persists source pixels. */
    crop: jsonb("crop_json"),
    /** `ImageIdentityPackQuality | null` — measurements only (face box, blur, occlusion,
     * padding). No embeddings, demographics or model-written descriptions ever land here. */
    quality: jsonb("quality_json"),
    /** `ImageIdentityPackWarningCode[]` — warnings may accompany a perfectly usable pack. */
    warningCodes: jsonb("warning_codes_json").notNull().default([]),
    /** An `ImageIdentityPackFailureCode` explaining a terminal `unusable`/`failed` row.
     * Stable code; the human-readable copy is produced at the UI boundary. */
    failureCode: text("failure_code"),
    failureMessage: text("failure_message"),
    /** The admin or owner behind a manual crop or recorded policy override. No cascade:
     * an audit trail that erases itself when the reviewer's account goes is not one. */
    reviewedByUserId: text("reviewed_by_user_id").references(() => users.id),
    reviewReason: text("review_reason"),
    reviewedAt: timestamp("reviewed_at", { withTimezone: true }),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    // Invariant 1 — at most ONE current revision per character — held at the storage
    // layer, so a lost promotion race fails loudly instead of leaving two "current"
    // packs for the sweep to find. Same device as `image_model_profiles_default_per_task`,
    // and bare column names inside sql`` for the same reason: the predicate is written
    // into the index definition, where a bound parameter cannot go.
    uniqueIndex("image_identity_packs_one_current_per_character").on(t.characterId).where(sql`current`),
    // The revision sequence. Its LEADING column doubles as the per-character lookup
    // index (the house ruling recorded on `personas`), so no separate character index.
    uniqueIndex("image_identity_packs_character_revision_unique").on(t.characterId, t.revision),
    // The derivation key: "is there already a revision for this character from these
    // exact bytes under these exact versions?" — the coalescing lookup that keeps two
    // concurrent ensure calls from deriving the same crop twice, and the diagnostic
    // lookup behind cleanup and sweep findings.
    index("image_identity_packs_derivation_idx").on(
      t.characterId,
      t.sourceContentHash,
      t.schemaVersion,
      t.derivationVersion,
      t.revision,
    ),
  ],
);

/**
 * Which character LoRA was trained from which identity pack revision.
 *
 * The two sides already exist: `image_identity_packs` holds the canonical face,
 * `image_loras` holds the weights and the rules for sending them. This row is
 * the only thing that knows they belong together — and, more usefully, when they
 * stop belonging together. A LoRA trained from revision 3 of a pack keeps
 * rendering perfectly after revision 4 becomes current; it just gradually stops
 * being a likeness of the character every other Vesper surface describes.
 * Nothing errors, so the drift has to be detectable from a row rather than from
 * somebody noticing.
 *
 * **It points at the pack REVISION, not the character.** Supersession is the
 * whole staleness signal (`evaluateIdentityLoraBinding`), and a character-keyed
 * row would have to re-derive it from a revision number it does not hold.
 *
 * **Several bindings per pack are normal.** Stage 4 trains rank 8 and rank 16
 * from one dataset and compares them, so both exist at once as `experimental`.
 * At most one may be `active`, held below by a partial unique index rather than
 * by application discipline — the same device as
 * `image_identity_packs_one_current_per_character`. A losing arm is `retired`,
 * never deleted: an image rendered under it still has to be able to say what
 * produced it.
 *
 * Both foreign keys cascade. A deleted character takes its packs and therefore
 * its bindings, and a LoRA removed from the library takes the rows claiming it
 * is a character's likeness — a binding whose weights are gone describes nothing.
 */
export const imageIdentityLoraBindings = pgTable(
  "image_identity_lora_bindings",
  {
    id: id(),
    identityPackId: text("identity_pack_id")
      .notNull()
      .references(() => imageIdentityPacks.id, { onDelete: "cascade" }),
    loraId: text("lora_id")
      .notNull()
      .references(() => imageLoras.id, { onDelete: "cascade" }),
    /** The base weights the LoRA was trained against — the only ones it is valid on. */
    baseCheckpoint: text("base_checkpoint").notNull(),
    /** `fingerprintSdTrainingDataset` over the training set. Recorded provenance, not yet compared. */
    datasetFingerprint: text("dataset_fingerprint").notNull(),
    datasetImageCount: integer("dataset_image_count").notNull(),
    /** `<family>/<slug>` of the package training recipe, plus the exact revision that ran. */
    trainingRecipeId: text("training_recipe_id").notNull(),
    trainingRecipeRevision: integer("training_recipe_revision").notNull(),
    rank: integer("rank").notNull(),
    /** The word the LoRA answers to, or null when the recipe trained none. */
    triggerToken: text("trigger_token"),
    /** The trainer's own id for the run — the way back to its logs and cost line. */
    trainingRunRef: text("training_run_ref"),
    state: text("state", { enum: identityLoraBindingStates }).notNull().default("experimental"),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    // The per-pack lookup, and the state filter that read always carries.
    index("image_identity_lora_bindings_pack_idx").on(t.identityPackId, t.state),
    // One promoted LoRA per pack. Bare column name inside sql`` for the reason
    // every partial index in this file gives: the predicate is written into the
    // index definition, where a bound parameter cannot go.
    uniqueIndex("image_identity_lora_bindings_one_active_per_pack")
      .on(t.identityPackId)
      .where(sql`state = 'active'`),
    // The same weights bound twice to the same pack is not a second arm, it is a
    // duplicate — two rows that would both claim to be the promotion candidate.
    uniqueIndex("image_identity_lora_bindings_pack_lora_unique").on(t.identityPackId, t.loraId),
    // A rank outside the contract's rail could never have trained, so it should
    // never be storable; the dataset count matches "a training set has images".
    check("image_identity_lora_bindings_rank_bounds", sql`${t.rank} >= 1 AND ${t.rank} <= 128`),
    check("image_identity_lora_bindings_dataset_size", sql`${t.datasetImageCount} >= 1`),
  ],
);

/**
 * An admin identity-reference trial run — one bounded, owner-scoped comparison
 * of reference strategies across a fixed
 * character/profile/fixture grid. The validated create-request is snapshotted
 * into `config_json` so a later registry or profile edit can never change what
 * a finished run claims it tested.
 *
 * Verdicts are NOT stored here. They used to be one jsonb array on this row,
 * which made every ruling a read-modify-write of the whole ledger: two admins
 * ruling on two different (profile, strategy) slots at once silently lost one
 * of the two verdicts. They live in `image_identity_pack_trial_verdicts`, one
 * row per ruling, upserted under a unique key that cannot lose a write.
 *
 * The status enum comes from the contract vocabulary (`imageIdentityPacks`'s
 * precedent) rather than being restated inline: a lifecycle position the parser
 * knows and the column rejects is a write that fails at 3am.
 */
export const imageIdentityPackTrialRuns = pgTable(
  "image_identity_pack_trial_runs",
  {
    id: id(),
    ownerId: text("owner_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    label: text("label").notNull(),
    status: text("status", { enum: trialRunStatuses }).notNull().default("draft"),
    /** The validated create-run request snapshot (contracts/images/identity-pack-trial.ts). */
    configJson: jsonb("config_json").notNull(),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [index("image_identity_pack_trial_runs_owner_idx").on(t.ownerId)],
);

/**
 * One cell of a trial run's grid — a single (character, profile, strategy,
 * prompt fixture) render attempt. The spec-time identity lives in `spec_json`
 * and the execution outcome in `result_json` (null until executed); both are
 * contract-validated jsonb, read back through the `readJsonColumn` pattern.
 * The output image is a `set null` safety net like the pack's crop pointer —
 * a deleted output makes the cell unreviewable, not invalid.
 *
 * `claim_token` / `claimed_at` are the DURABLE EXECUTION CLAIM. A pass takes a
 * cell by compare-and-set from `planned` to `running`, stamping both; it settles
 * by compare-and-set from `running` AND the same token to a terminal status. The
 * in-process execution lock cannot serialize two machines, and a claim held only
 * in memory dies with the process that took it — so without these columns a
 * restart mid-pass leaves the cell `planned` and the next pass pays the provider
 * a second time for one cell's evidence. A claim left behind by a dead worker is
 * recoverable only after a bounded interval, never by resetting the cell on
 * sight: `running` records "this render may already have been paid for".
 */
export const imageIdentityPackTrialCells = pgTable(
  "image_identity_pack_trial_cells",
  {
    id: id(),
    runId: text("run_id").notNull(),
    /**
     * Deterministic `characterId:profileId:fixtureId:strategy:variantKey` plan
     * key (`trialCellKey` in the lib). Plain ascending order over this column is
     * the execution order, and the component order is load-bearing: it keeps
     * every arm of one (character, profile, fixture) comparison group adjacent,
     * so unseeded paired renders happen as close together as practical.
     */
    cellKey: text("cell_key").notNull(),
    status: text("status", { enum: trialCellStatuses }).notNull().default("planned"),
    specJson: jsonb("spec_json").notNull(),
    resultJson: jsonb("result_json"),
    /** Private Civitai claim and receipt; never projected into the evaluation result. */
    civitaiCheckpoint: jsonb("civitai_checkpoint"),
    outputImageId: text("output_image_id").references(() => images.id, { onDelete: "set null" }),
    /** The claiming pass's token — null on every cell no pass has taken. */
    claimToken: text("claim_token"),
    /** When the claim was stamped, so a stale claim can be aged out on a clock
     * rather than on a guess about which worker is alive. */
    claimedAt: timestamp("claimed_at", { withTimezone: true }),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    // Named short: drizzle's auto-generated FK name would exceed Postgres's
    // 63-char identifier cap (both table names are long), and a silently
    // truncated constraint name is a drift trap for later migrations.
    foreignKey({
      name: "image_identity_pack_trial_cells_run_fk",
      columns: [t.runId],
      foreignColumns: [imageIdentityPackTrialRuns.id],
    }).onDelete("cascade"),
    // The composite unique's LEADING column doubles as the per-run lookup index
    // (the house ruling recorded on `personas`).
    uniqueIndex("image_identity_pack_trial_cells_run_cell_key_unique").on(t.runId, t.cellKey),
    // The execute path's hot filter: "which cells of this run are still
    // planned?" runs on every pass and again after it settles, and the
    // cell-key unique above cannot serve it (status is not in that index).
    index("image_identity_pack_trial_cells_run_status_idx").on(t.runId, t.status),
  ],
);

/**
 * A submitted blinded pair grade — insert-once under unique `(run_id, pair_id)`,
 * so a double submission fails loudly (`grade_conflict`) instead of averaging.
 * `left_is_a` persists the blind left/right↔A/B mapping the reviewer actually
 * saw; unblinding happens only in aggregation. The reviewer FK carries no
 * cascade for the same reason as `image_identity_packs.reviewed_by_user_id`:
 * an audit trail that erases itself when the reviewer's account goes is not one.
 */
export const imageIdentityPackTrialGrades = pgTable(
  "image_identity_pack_trial_grades",
  {
    id: id(),
    runId: text("run_id").notNull(),
    /** Deterministic sorted-cell-id pair key (lib/images/identity-pack-trial.ts). */
    pairId: text("pair_id").notNull(),
    cellAId: text("cell_a_id").notNull(),
    cellBId: text("cell_b_id").notNull(),
    leftIsA: boolean("left_is_a").notNull(),
    gradesJson: jsonb("grades_json").notNull(),
    reviewedByUserId: text("reviewed_by_user_id"),
    createdAt: createdAt(),
  },
  (t) => [
    // Named short — see the cells table: the auto-generated names would exceed
    // Postgres's 63-char identifier cap.
    foreignKey({
      name: "image_identity_pack_trial_grades_run_fk",
      columns: [t.runId],
      foreignColumns: [imageIdentityPackTrialRuns.id],
    }).onDelete("cascade"),
    foreignKey({
      name: "image_identity_pack_trial_grades_cell_a_fk",
      columns: [t.cellAId],
      foreignColumns: [imageIdentityPackTrialCells.id],
    }).onDelete("cascade"),
    foreignKey({
      name: "image_identity_pack_trial_grades_cell_b_fk",
      columns: [t.cellBId],
      foreignColumns: [imageIdentityPackTrialCells.id],
    }).onDelete("cascade"),
    foreignKey({
      name: "image_identity_pack_trial_grades_reviewer_fk",
      columns: [t.reviewedByUserId],
      foreignColumns: [users.id],
    }),
    uniqueIndex("image_identity_pack_trial_grades_run_pair_unique").on(t.runId, t.pairId),
  ],
);

/**
 * One authoritative ruling per (run, profile, strategy).
 *
 * This table replaces the run row's `verdicts_json` array, and the reason is
 * lost updates: recording a verdict there meant reading the whole array,
 * filtering out the slot being ruled, appending the new entry and writing the
 * array back. Two admins ruling on two DIFFERENT slots concurrently both read
 * the same array and the second write erased the first — a promotion decision
 * silently vanishing, in the one ledger the whole blinded procedure exists to
 * produce. One row per ruling under the unique below makes each ruling its own
 * write, and revision is an upsert on that key rather than a rewrite of
 * everybody else's.
 *
 * `override_incomplete_review` records that the admin ruled BEFORE every
 * reviewable pair was graded (`review_incomplete` otherwise refuses the
 * verdict). It is stored on the ruling rather than inferred later because
 * whether the evidence was complete AT DECISION TIME is unrecoverable once more
 * grades arrive, and a promotion made on half the pairs must stay
 * distinguishable from one made on all of them.
 *
 * The decider FK carries no cascade for the same reason as
 * `image_identity_packs.reviewed_by_user_id`: an audit trail that erases itself
 * when the decider's account goes is not one. It is `not null` — a ruling with
 * no actor is not an audit record — which is the one place this diverges from
 * the grades table's nullable reviewer column.
 */
export const imageIdentityPackTrialVerdicts = pgTable(
  "image_identity_pack_trial_verdicts",
  {
    // No `$defaultFn`: the service supplies `newId()` explicitly, because the
    // upsert's insert half must name the id it would use even when the conflict
    // arm wins and that id is discarded.
    id: text("id").primaryKey(),
    runId: text("run_id").notNull(),
    profileId: text("profile_id").notNull(),
    identityStrategy: text("identity_strategy", { enum: identityReferenceStrategies }).notNull(),
    verdict: text("verdict", { enum: trialVerdicts }).notNull(),
    /** Required: a promotion with no stated reason is indistinguishable from a
     * mistake six months later. */
    reason: text("reason").notNull(),
    /** The identity-pack policy version in force when the ruling was made. */
    policyVersion: text("policy_version").notNull(),
    overrideIncompleteReview: boolean("override_incomplete_review").notNull().default(false),
    decidedByUserId: text("decided_by_user_id").notNull(),
    decidedAt: timestamp("decided_at", { withTimezone: true }).notNull(),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    // Named short — see the cells table: the auto-generated names would exceed
    // Postgres's 63-char identifier cap.
    foreignKey({
      name: "image_identity_pack_trial_verdicts_run_fk",
      columns: [t.runId],
      foreignColumns: [imageIdentityPackTrialRuns.id],
    }).onDelete("cascade"),
    foreignKey({
      name: "image_identity_pack_trial_verdicts_decider_fk",
      columns: [t.decidedByUserId],
      foreignColumns: [users.id],
    }),
    // The upsert target, and the guarantee the service is allowed to assume
    // rather than re-check: one ruling per slot, revised in place, never
    // duplicated by a concurrent submission. Its LEADING column doubles as the
    // per-run lookup index (the house ruling recorded on `personas`).
    uniqueIndex("image_identity_pack_trial_verdicts_run_combo_unique").on(t.runId, t.profileId, t.identityStrategy),
  ],
);
