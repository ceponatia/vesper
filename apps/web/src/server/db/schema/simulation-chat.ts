import {
  bigint,
  foreignKey,
  unique,
  index,
  integer,
  jsonb,
  pgTable,
  primaryKey,
  text,
  timestamp,
} from "drizzle-orm/pg-core";
import { users } from "./accounts";
import { characterChats } from "./chat";
import { simBranches } from "./simulation-branches";
import { id, createdAt, updatedAt } from "./columns";

// Durable links to the chat lane live downstream of both chat and Worlds tables.
/**
 * Route-level idempotency for successor sim-commands. One row per
 * `(chatId, requestId)` — the stable token the client
 * mints per tap. Under the shared `chat_exchange` lock the route records `started`
 * BEFORE executing, then `completed` with the full HTTP result (status + body), so
 * a retry replays the recorded response verbatim instead of re-running the drain or
 * writing a second world beat. A canonical `(kind, payload)` hash guards a reused
 * requestId carrying a DIFFERENT action (→ `idempotency_mismatch`). Beats and step
 * commands carry their own deterministic ids, so a crash between execute and
 * `completed` still dedupes at the insert when the retry re-executes. This is a
 * CHAT-scoped replay table, distinct from `sim_commands` (branch-scoped, the
 * command-runner's own per-envelope dedupe) — one uniform route-level replay path.
 */
export const simCommandRequests = pgTable(
  "sim_command_requests",
  {
    chatId: text("chat_id")
      .notNull()
      .references(() => characterChats.id, { onDelete: "cascade" }),
    requestId: text("request_id").notNull(),
    kind: text("kind").notNull(),
    payloadHash: text("payload_hash").notNull(),
    /**
     * The branch story-clock captured when this request FIRST started — the stable
     * anchor a relative command (`advance_time`, target = clock + minutes) re-derives
     * its absolute target from on a crash-remnant re-execution, so a retry lands the
     * same clock instead of advancing a second time. Null for callers with no branch
     * clock at record time.
     */
    preClockStorySecond: bigint("pre_clock_story_second", { mode: "number" }),
    state: text("state", { enum: ["started", "completed", "failed"] })
      .notNull()
      .default("started"),
    /** The recorded HTTP result — null until `completed`. */
    resultStatus: integer("result_status"),
    resultBody: jsonb("result_body"),
    /** Result-shape tag (the command kind) for forward-compatible replay interpretation. */
    schemaTag: text("schema_tag"),
    startedAt: createdAt(),
    completedAt: timestamp("completed_at", { withTimezone: true }),
    updatedAt: updatedAt(),
  },
  (t) => [
    primaryKey({ name: "sim_command_requests_chat_request_pk", columns: [t.chatId, t.requestId] }),
    index("sim_command_requests_state_idx").on(t.state, t.startedAt),
  ],
);

/**
 * The non-terminal provisioning states — a request that has begun but has not
 * yet reached `ready` or `failed`. These hold a quota slot (an in-flight world
 * is a world) and, from slice 2, protect their world from the orphan sweeper.
 */
export const simProvisioningPendingStates = [
  "requested",
  "world_created",
  "chat_created",
  "relationships_seeded",
] as const;

/**
 * Resumable successor-world provisioning (ruling E20-3) — the
 * `sim_command_requests` shape, owner-scoped.
 *
 * One row per `(ownerId, requestId)`: the stable token the Worlds page mints
 * per create intent. The POST runs under `successor_provision:<ownerId>` and
 * advances this record after each committed step, so a crash leaves a durable
 * resume point instead of the old `seed_failed` / `flip_failed` half-states —
 * an unrouted chat plus a live orphan world that no retry could ever reclaim.
 * Because the world identity is DERIVED from this key
 * (`deriveProvisioningStamp`), a resume re-runs the remaining steps against the
 * SAME ids and converges to one world / one chat.
 *
 * `worldId` / `branchId` / `chatId` are SOFT pointers (no FK): compensating
 * cleanup deletes the graph they name while this row survives to record the
 * failure, and a later chat delete (E20-1) must not cascade the audit away.
 */
export const simProvisioningRequests = pgTable(
  "sim_provisioning_requests",
  {
    ownerId: text("owner_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    requestId: text("request_id").notNull(),
    /** Canonical hash of `(characterId, title)` — a same-key different-ask is `idempotency_mismatch`. */
    payloadHash: text("payload_hash").notNull(),
    state: text("state", {
      enum: ["requested", "world_created", "chat_created", "relationships_seeded", "ready", "failed"],
    })
      .notNull()
      .default("requested"),
    /** Derived identities, recorded as each step commits — null until that step is reached. */
    worldId: text("world_id"),
    branchId: text("branch_id"),
    chatId: text("chat_id"),
    /** The recorded 201 — replayed verbatim for a same-key re-POST. Null until `ready`. */
    response: jsonb("response"),
    httpStatus: integer("http_status"),
    /** Why it failed, for the operator — never returned to the caller. */
    error: text("error"),
    startedAt: createdAt(),
    completedAt: timestamp("completed_at", { withTimezone: true }),
    updatedAt: updatedAt(),
  },
  (t) => [
    primaryKey({ name: "sim_provisioning_requests_owner_request_pk", columns: [t.ownerId, t.requestId] }),
    // The honest quota (slice 4) counts this owner's non-terminal records; the
    // orphan sweeper (slice 2) reads them by state to spare in-flight worlds.
    index("sim_provisioning_requests_owner_state_idx").on(t.ownerId, t.state),
  ],
);

/**
 * R4 shadow divergences: one row per compared domain
 * per shadowed exchange — the queryable substrate the shadow-parity report is
 * computed from. `legacy`/`successor` hold each lane's raw view of the domain;
 * `verdict` is the durable triage state ("ruled intentional" survives here,
 * not in a doc). Rows are observations, never effects — deleting them all
 * changes nothing about either lane.
 *
 * Retention is chat-scoped: rows outlive the mirror branch/world they were
 * recorded against, so stopping a comparison session (which deletes a managed
 * mirror world) keeps every recorded comparison and ruling. `branch_id` is
 * provenance only — nothing reads it back — and goes null when its branch is
 * deleted.
 */
export const simShadowDivergences = pgTable(
  "sim_shadow_divergences",
  {
    id: id(),
    chatId: text("chat_id")
      .notNull()
      .references(() => characterChats.id, { onDelete: "cascade" }),
    /** The settled assistant message this comparison anchors to. */
    messageId: text("message_id").notNull(),
    /** Provenance of the successor side. Null once the mirror branch is gone. */
    branchId: text("branch_id").references(() => simBranches.id, { onDelete: "set null" }),
    /** Compared domain: prose | presence | meters | clock — vocabulary grows without migration. */
    domain: text("domain").notNull(),
    legacy: jsonb("legacy").notNull(),
    successor: jsonb("successor").notNull(),
    /** One-line human summary of what differs (or "" when the row is informational). */
    detail: text("detail").notNull().default(""),
    verdict: text("verdict", { enum: ["open", "intentional", "fixed"] })
      .notNull()
      .default("open"),
    createdAt: createdAt(),
  },
  (t) => [
    index("sim_shadow_divergences_chat_idx").on(t.chatId, t.createdAt),
    index("sim_shadow_divergences_verdict_idx").on(t.verdict),
  ],
);

/** World membership survives deletion of a Library character and its legacy participant row. */
export const worldChatMembers = pgTable("world_chat_members", {
  chatId: text("chat_id").notNull().references(() => characterChats.id, { onDelete: "cascade" }),
  actorId: text("actor_id").notNull(),
  memoryGroupId: text("memory_group_id").notNull(),
  sort: integer("sort").notNull(),
}, (t) => [
  primaryKey({ columns: [t.chatId, t.actorId] }),
  unique("world_chat_member_order").on(t.chatId, t.sort),
]);

/** Preserve both ends of a directed edge when a group conversation becomes a world. */
export const worldChatRelationships = pgTable("world_chat_relationships", {
  chatId: text("chat_id").notNull(),
  fromActorId: text("from_actor_id").notNull(),
  toActorId: text("to_actor_id").notNull(),
  record: jsonb("record").notNull(),
}, (t) => [
  primaryKey({ columns: [t.chatId, t.fromActorId, t.toActorId] }),
  foreignKey({
    name: "world_relationship_from_member_fk",
    columns: [t.chatId, t.fromActorId],
    foreignColumns: [worldChatMembers.chatId, worldChatMembers.actorId],
  }).onDelete("cascade"),
  foreignKey({
    name: "world_relationship_to_member_fk",
    columns: [t.chatId, t.toActorId],
    foreignColumns: [worldChatMembers.chatId, worldChatMembers.actorId],
  }).onDelete("cascade"),
]);

/** Immutable, branch-local revisions. A fork inherits parent revisions through its fork sequence. */
export const worldCharacterRevisions = pgTable("world_character_revisions", {
  branchId: text("branch_id").notNull().references(() => simBranches.id, { onDelete: "cascade" }),
  actorId: text("actor_id").notNull(),
  sequence: bigint("sequence", { mode: "number" }).notNull(),
  ownerId: text("owner_id").notNull(),
  sourceId: text("source_id"),
  name: text("name").notNull(),
  profile: jsonb("profile").notNull().default({}),
  tags: jsonb("tags").notNull().default([]),
  avatarImageId: text("avatar_image_id"),
  acceptedAvatarImageId: text("accepted_avatar_image_id"),
  chatModel: text("chat_model").notNull().default(""),
  provenance: text("provenance", { enum: ["creation", "backfill", "import", "unavailable"] }).notNull().default("creation"),
  requestId: text("request_id"),
  requestHash: text("request_hash"),
  createdAt: createdAt(),
}, (t) => [
  primaryKey({ name: "world_character_revision_pk", columns: [t.branchId, t.actorId, t.sequence] }),
  unique("world_character_import_request").on(t.branchId, t.requestId),
  index("world_character_portrait").on(t.avatarImageId),
  index("world_character_identity").on(t.acceptedAvatarImageId),
]);
