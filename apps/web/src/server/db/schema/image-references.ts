import { sql } from "drizzle-orm";
import {
  boolean,
  check,
  index,
  integer,
  jsonb,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
} from "drizzle-orm/pg-core";
import {
  referenceViewMethods,
  referenceViewStatuses,
  referenceViewVerdicts,
} from "@/contracts/images/reference-views";
import { bodyReferenceTags } from "@/contracts/images/body-references";
import {
  visualExtractionProposalStatuses,
  visualExtractionRunStatuses,
  visualExtractionTargetOwners,
} from "@/contracts/visual-state/extraction";
import { users } from "./accounts";
import { characters } from "./library";
import { images } from "./image-assets";
import { id, createdAt, updatedAt } from "./columns";

/**
 * App-wide reference-view overrides. No foreign key: removing a selected
 * profile must remain visible as an unavailable preference, not reroute a job.
 * A stored null for the shared key explicitly selects the New Variant default.
 */
export const imageReferenceViewDefaults = pgTable("image_reference_view_defaults", {
  key: text("key").primaryKey(),
  profileId: text("profile_id"),
});

/**
 * One slot of a character's **reference view set** — the accepted portrait
 * re-rendered from another angle, in one wardrobe state.
 *
 * A table rather than `images.meta` for the reasons `image_identity_packs` gives
 * and one more of its own: a slot has a REVIEW, and a review is a relational
 * fact about a person and a moment, not a note on a file. The row is
 * authoritative; the hidden `reference_view` asset's `images.meta` is diagnostic
 * provenance only and must never be used to DISCOVER a slot's current view.
 *
 * **Attempts are rows.** A render, a retry, a rejection and an owner upload are
 * distinct claims about the same slot, so each takes its own row and the
 * previous one is marked `superseded`. Rejections stay auditable, an owner can
 * see what was replaced, and — the point of keeping them — nothing is ever
 * deleted when the portrait changes. Staleness is decided at READ time by
 * comparing `source_image_id` against the character's accepted pointer, so
 * re-accepting the earlier portrait revives exactly the views that were rendered
 * from it.
 *
 * Exactly one row per (character, angle, wardrobe) may carry `current`, enforced
 * below by a partial unique index rather than by application discipline — the
 * same device as `image_identity_packs_one_current_per_character`.
 *
 * `image_id` is a `set null` safety net, not the integrity story: a view whose
 * asset went null is not consumable (the read-time projection refuses it), and
 * it may not keep anchoring renders just because the row survives. Deleting the
 * character deletes the row outright — this is operational data, and it does not
 * inherit the Gallery-retention exception that keeps user-visible images.
 */
export const characterReferenceViews = pgTable(
  "character_reference_views",
  {
    id: id(),
    characterId: text("character_id")
      .notNull()
      .references(() => characters.id, { onDelete: "cascade" }),
    /** A `referenceViewAngleIds` member. Text, not an enum: the angle registry is an
     * extension point, and a row whose id left the registry is dropped at read time
     * with a diagnostic rather than made unstorable. */
    angleId: text("angle_id").notNull(),
    /** A `referenceViewWardrobes` member, on the same registry-not-enum rule as the angle. */
    wardrobe: text("wardrobe").notNull(),
    current: boolean("current").notNull().default(false),
    /** The accepted portrait this view was rendered from. */
    sourceImageId: text("source_image_id").references(() => images.id, { onDelete: "set null" }),
    /**
     * SHA-256 over the STORED normalized webp bytes of that portrait, not the
     * upload — `image_identity_packs.source_content_hash`'s rule, for its reason:
     * a byte-level change invalidates the view even when the new portrait looks
     * identical, and the system must never claim a view was derived from bytes it
     * did not read.
     */
    sourceContentHash: text("source_content_hash").notNull(),
    /**
     * The produced asset. Null while pending. A failed render keeps its own
     * failed `images` row here, so a paid output whose download failed can be
     * recovered; the sheet never draws or consumes a failed row's link, and the
     * failed-row retention ends it by deleting that row (`set null`).
     */
    imageId: text("image_id").references(() => images.id, { onDelete: "set null" }),
    status: text("status", { enum: referenceViewStatuses }).notNull().default("pending"),
    /** Null until a row has actually produced a view (a `pending` or failed row). */
    method: text("method", { enum: referenceViewMethods }),
    /** `REFERENCE_VIEW_GENERATION_VERSION` at build time — a row behind it reads stale. */
    generationVersion: integer("generation_version").notNull(),
    /** A stable `classifyImageFailure` bucket; the human copy is produced at the UI boundary. */
    failureCode: text("failure_code"),
    failureMessage: text("failure_message"),
    /**
     * The owner's ruling on THIS attempt, written by a review or an upload and
     * cleared only by explicit Undo — the review fact survives supersession.
     *
     * `status` cannot carry it: a retired row's status becomes `superseded` the
     * instant the next attempt claims the slot, flattening a rejection and an
     * approval into the same word. Null means nobody ruled before the attempt was
     * replaced, which is an honest and ordinary outcome rather than missing data.
     */
    verdict: text("verdict", { enum: referenceViewVerdicts }),
    /** Monotonic token for attempt-bound review and undo. */
    reviewRevision: integer("review_revision").notNull().default(0),
    /** Optional rejection provenance, parsed with referenceViewFeedbackSchema on read. */
    feedback: jsonb("feedback"),
    /** The owner whose eye approved or rejected this view, or who uploaded it (an
     * owner-supplied view is the owner's own review). No cascade, for the same reason
     * as `image_identity_packs.reviewed_by_user_id`: an audit trail that erases itself
     * when the reviewer's account goes is not one. */
    reviewedByUserId: text("reviewed_by_user_id").references(() => users.id),
    reviewedAt: timestamp("reviewed_at", { withTimezone: true }),
    /**
     * The upstream slot's attempt this view was rendered FROM — the approved view
     * whose bytes rode the render as its body reference (`referenceViewUpstream`
     * in `contracts/images/reference-views.ts`). Read-time staleness compares it
     * with that slot's approved current attempt, exactly as `source_image_id` is
     * compared with the accepted portrait. It names the upstream's LINEAGE
     * (`origin_attempt_id ?? id`), so a restored copy of that attempt still counts
     * as the view this one was rendered from.
     *
     * Null for the root view, for an upload, for a render whose model had no room
     * for the upstream image, and for every row built before the build order
     * existed — none of them was rendered from an upstream view, so none of them
     * can go stale by one. Not a foreign key: rows are deleted only with their
     * character, and an id that matches no approved attempt already reads stale.
     */
    upstreamViewId: text("upstream_view_id"),
    /**
     * The character's body-image set this view was rendered against
     * (`bodyReferenceSetKey` in `contracts/images/body-references.ts`: each sendable
     * image's id and tag, in slot order). Read-time staleness compares it with the
     * character's set now, so adding, replacing, removing or re-tagging a body image
     * marks the rendered views out of date without a write.
     *
     * Null is the EMPTY set: every row built before body images existed was
     * rendered against none, so a character that never adds one sees no change and
     * a character's first image makes its rendered views stale. An upload is exempt
     * from the comparison and stores null. Not a foreign key, for `upstream_view_id`'s
     * reason: a set that matches nothing current already reads stale.
     */
    bodyReferenceSet: text("body_reference_set"),
    /**
     * The attempt whose bytes this row is a copy of — set only by "Use this
     * version", to the original's own lineage (`origin_attempt_id ?? id`), so a
     * chain of restorations still names the attempt that was actually rendered.
     * A row's LINEAGE is `origin_attempt_id ?? id`, and that is what a view built
     * from it records as `upstream_view_id`: restoring the attempt a dependent was
     * rendered from revives the dependent exactly as Undo then Approve does.
     *
     * Null for a rendered or uploaded row — its lineage is its own id — and for
     * every row restored before the column existed, whose dependents read stale
     * as they did before. Not a foreign key, for `upstream_view_id`'s reason.
     */
    originAttemptId: text("origin_attempt_id"),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    // At most ONE current row per slot, held at the storage layer so a lost
    // reservation race fails loudly instead of leaving two "current" views for the
    // studio to pick between. Bare column name inside sql`` for the reason the pack
    // index gives: the predicate is written into the index definition, where a bound
    // parameter cannot go.
    uniqueIndex("character_reference_views_one_current_per_slot")
      .on(t.characterId, t.angleId, t.wardrobe)
      .where(sql`current`),
    // The per-slot history read, newest first — and its leading column doubles as the
    // per-character lookup index (the house ruling recorded on `personas`).
    index("character_reference_views_slot_idx").on(t.characterId, t.angleId, t.wardrobe, t.createdAt),
  ],
);

/**
 * A character's full-body images (#671): at most two, each in a fixed slot with
 * a tag saying whether it shows the body dressed or undressed
 * (`contracts/images/body-references.ts`). They are inputs to the reference-view
 * build — sent beside the identity pack for body shape, proportions and height —
 * and nothing else reads them.
 *
 * A table rather than columns on `characters`, for the retention discipline the
 * other hidden kinds keep: replacing or removing an image RETIRES its row
 * (`current = false`, which bumps `updated_at`), and the reference-view sweep
 * collects a retired row's asset — and with it, through the cascade, the row —
 * a week later. Two slot columns on the character could only forget the old id
 * the instant it was replaced. Setting an image is not an approval step: a
 * current row is in use, and each view built from it is reviewed as any view is.
 */
export const characterBodyReferences = pgTable(
  "character_body_references",
  {
    id: id(),
    characterId: text("character_id")
      .notNull()
      .references(() => characters.id, { onDelete: "cascade" }),
    /** A `bodyReferenceSlots` member — 1 or 2, held by the check below. */
    slot: integer("slot").notNull(),
    /**
     * The `body_reference` asset. Cascades: an image deleted by any path takes its
     * row with it, so a slot can never point at bytes that are gone — and the
     * sweep's purge of a retired image is also the delete of its row.
     */
    imageId: text("image_id")
      .notNull()
      .references(() => images.id, { onDelete: "cascade" }),
    /** What the image shows; the owner may change it after upload. */
    tag: text("tag", { enum: bodyReferenceTags }).notNull(),
    /** In use. A replaced or removed image's row is retired, never rewritten. */
    current: boolean("current").notNull().default(true),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    // At most ONE current image per slot, at the storage layer — the guard that
    // makes a third image unrepresentable rather than merely unoffered.
    uniqueIndex("character_body_references_one_current_per_slot")
      .on(t.characterId, t.slot)
      .where(sql`current`),
    check("character_body_references_slot_range", sql`${t.slot} IN (1, 2)`),
  ],
);

/**
 * One offline reference-image extraction run: an admin registered an
 * extractor's structured proposals about one character's canonical image.
 * Admin-only (`/api/admin/self/reference-extractions`), review-first — a row
 * here never touches a canonical owner; only a reviewed acceptance on a
 * PROPOSAL row does, through the owner's own write path.
 *
 * `source_hash` is SHA-256 over the STORED webp bytes, computed server-side at
 * registration (the `image_identity_packs.source_content_hash` rule: never
 * claim derivation from bytes the system did not read). The image FK is
 * SET NULL like the identity pack's: a deleted portrait does not erase the
 * review record derived from it — the hash still names the exact input.
 *
 * Registering a new run for the same (character, source image) supersedes the
 * prior open one: its PENDING proposals close as `superseded`, while decided
 * proposals keep their ruling forever (they are what re-runs reconcile
 * against). Statuses come from the contract vocabulary so the column and the
 * parser cannot drift.
 */
export const visualReferenceExtractions = pgTable(
  "visual_reference_extractions",
  {
    id: id(),
    ownerId: text("owner_id").notNull().references(() => users.id),
    characterId: text("character_id")
      .notNull()
      .references(() => characters.id, { onDelete: "cascade" }),
    sourceImageId: text("source_image_id").references(() => images.id, { onDelete: "set null" }),
    sourceHash: text("source_hash").notNull(),
    extractorId: text("extractor_id").notNull(),
    extractorVersion: text("extractor_version").notNull(),
    status: text("status", { enum: visualExtractionRunStatuses }).notNull().default("open"),
    createdAt: createdAt(),
  },
  (t) => [
    // The review page's one listing query: a character's runs, newest first. Its
    // LEADING column doubles as the per-character lookup index (the house ruling
    // recorded on `personas`).
    index("visual_reference_extractions_character_idx").on(t.characterId, t.createdAt),
  ],
);

/**
 * One extraction proposal with its review state — its own row, not a jsonb
 * array on the run, for the reason `image_identity_pack_trial_verdicts` gives:
 * a per-proposal ruling as a read-modify-write over one blob silently loses a
 * concurrent ruling.
 *
 * `slot_key` is the claim's stable identity across runs and extractor versions
 * (`visualExtractionSlotKey`), and the slot index below is what registration
 * reconciles a re-run against: the newest DECIDED row per slot either carries
 * its ruling onto the new run (same machine claim) or marks the new row
 * conflicted (`conflict_with_proposal_id`) — never overwritten.
 *
 * `baseline_json` stores the diff against canonical truth AS REGISTERED
 * (`VisualExtractionProposalDiff`, minus values recoverable elsewhere); review
 * reads recompute a fresh diff, and the accept path requires the reviewer to
 * echo the fresh diff's `currentDigest`, so an accept can only land against
 * canonical state the reviewer actually saw. `edited_value_json` is the
 * reviewer's manual edit; it survives supersession by riding the carry.
 * Reviewer FK carries no cascade (the `image_identity_packs` audit-trail rule).
 */
export const visualReferenceProposals = pgTable(
  "visual_reference_proposals",
  {
    id: id(),
    extractionId: text("extraction_id")
      .notNull()
      .references(() => visualReferenceExtractions.id, { onDelete: "cascade" }),
    /** Denormalized from the run for the cross-run slot lookup. */
    characterId: text("character_id")
      .notNull()
      .references(() => characters.id, { onDelete: "cascade" }),
    slotKey: text("slot_key").notNull(),
    targetOwner: text("target_owner", { enum: visualExtractionTargetOwners }).notNull(),
    kindId: text("kind_id").notNull(),
    /** `BodyLocusRef | null` — required for located_fact/presentation targets, absent for attributes. */
    locus: jsonb("locus_json"),
    /** The machine's proposed value, as re-issued by the target owner's parser. */
    value: jsonb("value_json").notNull(),
    proposedFingerprint: text("proposed_fingerprint").notNull(),
    /** Extractor confidence, fixed-point 0…10 000. Display only: confidence never grants overwrite. */
    confidence: integer("confidence").notNull(),
    /** `VisualExtractionImageRegion | null` — evidence highlight, never truth. */
    evidenceRegion: jsonb("evidence_region_json"),
    /** The registration-time diff against canonical truth. */
    baseline: jsonb("baseline_json").notNull(),
    status: text("status", { enum: visualExtractionProposalStatuses }).notNull().default("pending"),
    editedValue: jsonb("edited_value_json"),
    /** The decided proposal whose ruling this row inherited at registration. */
    carriedFromProposalId: text("carried_from_proposal_id"),
    /** The decided proposal this row's machine claim disagrees with. */
    conflictWithProposalId: text("conflict_with_proposal_id"),
    reviewedByUserId: text("reviewed_by_user_id").references(() => users.id),
    reviewedAt: timestamp("reviewed_at", { withTimezone: true }),
    appliedAt: timestamp("applied_at", { withTimezone: true }),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    index("visual_reference_proposals_extraction_idx").on(t.extractionId),
    // The reconcile lookup: a character's decided rulings per slot, newest first.
    index("visual_reference_proposals_slot_idx").on(t.characterId, t.slotKey, t.createdAt),
  ],
);
