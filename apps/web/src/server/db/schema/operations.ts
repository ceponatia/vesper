import {
  bigint,
  index,
  integer,
  jsonb,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
} from "drizzle-orm/pg-core";
import { users } from "./accounts";
import { characterChats } from "./chat";
import { id, createdAt, updatedAt } from "./columns";

export const jobs = pgTable(
  "jobs",
  {
    id: id(),
    type: text("type", {
      // `lab_image` / `lab_control_extract`: the Advanced Image Lab's experiment render
      // and its control-fixture extraction. Both reach an image provider, so both map to
      // the image lane in `providerLaneFor`.
      // `generator_image`: one Image Generator run — an image-provider render,
      // so it maps to the image lane as well.
      enum: ["post_turn", "reconcile", "inner_note", "chat_summary", "chat_scene_sketch", "chat_meanwhile", "chat_look_image", "chat_place_image", "scene_image", "chat_scene_image", "avatar", "portrait_variant", "entity_image", "embed_refresh", "image_sweep", "item_classify", "identity_pack", "lab_image", "lab_control_extract", "generator_image", "reference_views", "character_authoring"],
    }).notNull(),
    /**
     * Who the work is being done for — the key the
     * per-user concurrency cap counts over. Nullable: system//engine-internal jobs
     * belong to no user, and legacy rows predate the column. Uncapped when null.
     */
    ownerId: text("owner_id").references(() => users.id),
    status: text("status", { enum: ["queued", "running", "done", "failed"] }).notNull().default("queued"),
    runnerId: text("runner_id"),
    heartbeatAt: timestamp("heartbeat_at", { withTimezone: true }).notNull().defaultNow(),
    payload: jsonb("payload").notNull().default({}),
    error: text("error"),
    attempts: integer("attempts").notNull().default(0),
    createdAt: createdAt(),
    startedAt: timestamp("started_at", { withTimezone: true }),
    finishedAt: timestamp("finished_at", { withTimezone: true }),
    /**
     * The conversation this job works for, when it is chat-scoped — the database
     * relationship that takes the row with its chat (`ON DELETE CASCADE`). Null for
     * system and library jobs (image sweep, avatars, entity images) that belong to
     * no conversation; those age out through retention instead.
     */
    chatId: text("chat_id").references(() => characterChats.id, { onDelete: "cascade" }),
  },
  (t) => [
    index("jobs_queued_idx").on(t.status, t.type),
    /** Backs the per-owner active-job count in the concurrency cap's conditional insert. */
    index("jobs_owner_status_idx").on(t.ownerId, t.status),
    index("jobs_chat_idx").on(t.chatId),
  ],
);

export const events = pgTable(
  "events",
  {
    id: id(),
    type: text("type").notNull(),
    payload: jsonb("payload").notNull().default({}),
    createdAt: createdAt(),
    /**
     * The conversation a chat-scoped event describes, when the writer had it — the
     * database relationship that takes the row with its chat (`ON DELETE CASCADE`).
     * Null for events that belong to no conversation (library image work, system
     * maintenance); those age out through retention instead.
     */
    chatId: text("chat_id").references(() => characterChats.id, { onDelete: "cascade" }),
  },
  (t) => [index("events_type_idx").on(t.type), index("events_chat_idx").on(t.chatId)],
);

/**
 * Durable usage accounting for cost-bearing work.
 *
 * Burst limits stay in-process — losing them to a restart is harmless. These do
 * not: an in-memory daily budget is reset by crash-looping the process, which is
 * precisely the move an abuser would make. One row per (owner, kind, UTC day).
 *
 * `windowStart` is a `YYYY-MM-DD` UTC date rather than a timestamp on purpose —
 * the reset boundary becomes a fact about the key, so nothing has to sweep
 * expired rows or fire a timer for a counter to roll over.
 */
export const usageCounters = pgTable(
  "usage_counters",
  {
    id: id(),
    ownerId: text("owner_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    /** A `UsageCounterKind` (src/server/api/quota.ts) — vocabulary is a code edit, never a migration. */
    kind: text("kind").notNull(),
    /** UTC calendar day, `YYYY-MM-DD`. */
    windowStart: text("window_start").notNull(),
    /** Monotonic within a window; bigint because byte counters outgrow int4 quickly. */
    amount: bigint("amount", { mode: "number" }).notNull().default(0),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    /** The upsert target — `ON CONFLICT` needs this to be unique, not merely indexed. */
    uniqueIndex("usage_counters_owner_kind_window_idx").on(t.ownerId, t.kind, t.windowStart),
  ],
);
