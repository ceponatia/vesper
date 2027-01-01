import { sql } from "drizzle-orm";
import { check, index, integer, jsonb, pgTable, text, timestamp } from "drizzle-orm/pg-core";
import type { RunpodMetrics } from "@/contracts/images/runpod";
import type { VideoMediaDigests, VideoSettings } from "@/contracts/images/video-lab";
import { users } from "./accounts";
import { createdAt } from "./columns";

/** Singleton spend authority for the opt-in Runpod pilot. No credentials or media. */
export const runpodWorkerLease = pgTable("runpod_worker_lease", {
  id: integer("id").primaryKey(),
  name: text("name").notNull(),
  podId: text("pod_id"),
  createdAt: createdAt(),
  providerSeenAt: timestamp("provider_seen_at", { withTimezone: true }),
  readyAt: timestamp("ready_at", { withTimezone: true }),
  terminationRequestedAt: timestamp("termination_requested_at", { withTimezone: true }),
  lastTerminationAttemptAt: timestamp("last_termination_attempt_at", { withTimezone: true }),
}, (t) => [check("runpod_worker_singleton", sql`${t.id} = 1`)]);

/** Pending before dispatch; published to history only when the MP4 is durable. */
export const runpodVideoRuns = pgTable("runpod_video_runs", {
  id: text("id").primaryKey(),
  ownerId: text("owner_id").notNull().references(() => users.id, { onDelete: "cascade" }),
  workerName: text("worker_name").notNull(),
  settings: jsonb("settings").$type<VideoSettings>().notNull(),
  mediaDigests: jsonb("media_digests").$type<VideoMediaDigests>().notNull(),
  metrics: jsonb("metrics").$type<RunpodMetrics>(),
  createdAt: createdAt(),
  savedAt: timestamp("saved_at", { withTimezone: true }),
}, (t) => [
  index("runpod_video_runs_owner_saved_idx").on(t.ownerId, t.savedAt.desc()).where(sql`${t.savedAt} IS NOT NULL`),
  check("runpod_video_runs_saved_metrics", sql`(${t.savedAt} IS NULL) = (${t.metrics} IS NULL)`),
]);

/** A receipt is reserved before paid submission and never exposed to clients. */
export const hostedVideoRuns = pgTable("hosted_video_runs", {
  id: text("id").primaryKey(),
  ownerId: text("owner_id").notNull().references(() => users.id, { onDelete: "cascade" }),
  provider: text("provider").$type<"wiro">().notNull(),
  model: text("model").notNull(),
  settings: jsonb("settings").$type<import("@/contracts/images/video-lab").HostedVideoDraft>().notNull(),
  mediaDigests: jsonb("media_digests").$type<VideoMediaDigests>().notNull(),
  status: text("status").$type<import("@/contracts/images/video-lab").HostedVideoRun["status"]>().notNull(),
  taskId: text("task_id"),
  taskToken: text("task_token"),
  outputSha256: text("output_sha256"),
  message: text("message"),
  createdAt: createdAt(),
  savedAt: timestamp("saved_at", { withTimezone: true }),
  cleanedAt: timestamp("cleaned_at", { withTimezone: true }),
}, (t) => [index("hosted_video_runs_owner_created_idx").on(t.ownerId, t.createdAt.desc(), t.id.desc())]);
