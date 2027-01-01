import {
  boolean,
  index,
  integer,
  jsonb,
  pgTable,
  primaryKey,
  text,
  timestamp,
} from "drizzle-orm/pg-core";
import { users } from "./accounts";
import { characters } from "./library";
import { narratorPromptTemplates } from "./narrator-prompts";
import { simBranches } from "./simulation-branches";
import { id, createdAt, updatedAt } from "./columns";

/**
 * A conversation (docs/character-chat/):
 * the chat lane's first-class record — the transcript, rolling summary, and
 * per-participant state hang off `chat_id`, so one character can host many
 * stories (a long-running main thread beside a fresh alternate-universe
 * scenario). Membership is the `chat_participants` join table (a roster of up to
 * 4, sort 0 = the primary participant). The multi-character substrate shipped
 * 2026-07-12: the exchange runs the
 * ensemble frame at a roster over 1 and is byte-identical at a roster of 1, and
 * scene images render every member whose `presence` is "present". The
 * `turn_context` layout is the piece that stays 1-on-1-only.
 * `archived_at` shelves a conversation read-only (restorable);
 * hard delete cascades transcript + summary + state (memory-group purge is
 * app-level — see `deleteChat`).
 */
export const characterChats = pgTable(
  "character_chats",
  {
    id: id(),
    ownerId: text("owner_id").notNull().references(() => users.id),
    /** User-editable; "" renders as an auto-title (the character's name). */
    title: text("title").notNull().default(""),
    // --- The chat-wide SCENARIO: what belongs to the
    // conversation, not any one character. Moved off character_chat_state
    // 2026-07-12 (backfilled from each chat's primary): the premise, the
    // SETTING-wide house rules (per-character divergence rides character TAGS,
    // never per-character rule lists), the shared scene memory, ONE story
    // clock (away members skip meter decay, never fork the timeline), the
    // one-shot skip note + skip history, and the scene render prefs.
    premise: text("premise").notNull().default(""),
    /** SocialReactionCard[] — the setting's active rules, applied to EVERY member. */
    activeSocialCards: jsonb("active_social_cards").notNull().default([]),
    sceneAuto: text("scene_auto").notNull().default("off"),
    sceneModel: text("scene_model").notNull().default("reference"),
    /**
     * Admin-only **scene composer** model override (a curated
     * `SCENE_COMPOSER_MODELS` id — lib/composer-models.ts). "" ⇒ the curated
     * default, which is every chat that has never been switched.
     *
     * A sibling of `agentReasoningProfile` rather than of `sceneModel`, and
     * deliberately NOT on the scenario: this is operational configuration for
     * comparing composer models, not story state, so retakes and state rollback
     * must never change it. (`sceneModel` picks the IMAGE model that paints the
     * shot; this picks the TEXT model that plans it.)
     */
    sceneComposerModel: text("scene_composer_model").notNull().default(""),
    /**
     * **Visual-state narration**, per conversation and OFF by default.
     *
     * On, the narrator receives the visual projection's two blocks — a short
     * must-not-contradict fence of what is visibly true, and at most two details
     * that just changed or just came into view — and the conversation's narrator
     * cue state is committed with each exchange.
     *
     * A per-chat switch rather than a deploy-wide flag (owner ruling 2026-08-17)
     * because the paid round could not measure the benefit: the trial's own gate
     * refused a verdict, so this ships as something to turn on and read rather
     * than something to enable everywhere. Operational configuration, not story
     * state — retakes and state rollback never change it, exactly like
     * `agentReasoningProfile` beside it.
     */
    visualStateNarration: boolean("visual_state_narration").notNull().default(false),
    /**
     * Admin-only structured-agent reasoning experiment. This is operational
     * configuration, not story state: retakes and state rollback never change it.
     */
    agentReasoningProfile: text("agent_reasoning_profile", {
      enum: ["off", "continuity", "synthesis", "broad_post_turn"],
    })
      .notNull()
      .default("off"),
    /**
     * The Narrator Prompt Lab template this conversation is experimenting with
     * — `null`, the default and every
     * pre-feature row, means Vesper's production narrator instructions.
     *
     * A sibling of `agentReasoningProfile` above, and for the same reason: this
     * is **operational configuration, not story state**. Retakes, regenerate,
     * rerun, state reset and simulation rollback never change it, it is not part
     * of `ChatScenario`, and no scenario preset carries it. Per CHAT rather than
     * per character on purpose — two conversations with the same character must
     * be able to run different instruction prompts for a parallel A/B.
     *
     * A real FK with `ON DELETE SET NULL`, which is the integrity backstop for a
     * genuine hard delete only. The NORMAL delete is SOFT (`deleted_at`), and
     * `softDeleteNarratorPromptTemplate` explicitly clears live selections in the
     * same transaction — those conversations fall back to production instructions
     * on their next exchange while the immutable revisions stay put, so historical
     * take provenance still resolves. Resolution is fail-open regardless: a
     * selection that does not resolve degrades to production with a diagnostic
     * rather than dead-ending the conversation.
     */
    narratorPromptTemplateId: text("narrator_prompt_template_id").references(
      () => narratorPromptTemplates.id,
      { onDelete: "set null" },
    ),
    /** One-on-one dialogue projection and its one rollback anchor, separate from scene location. */
    conversationState: jsonb("conversation_state").notNull().default({}),
    /** ChatSceneMemory — the shared imagined setting. */
    sceneMemory: jsonb("scene_memory").notNull().default({}),
    /**
     * `ChatPlayerState` (contracts/players/chat-player-state.ts) — **who the player is
     * in this conversation and what they're wearing**. Chat-wide, like every other
     * field in this block: one player, many roster
     * characters. `{}` ⇒ no pick ⇒ the resolver falls to the owner's default persona.
     *
     * ONE jsonb column rather than five, following `scene_memory`'s precedent — field
     * additions here are never migrations. Parsed with `parseOr` at the read boundary.
     * It rides the `pre_exchange_scenario` rollback snapshot, so "another take" can't
     * leave the player undressed by a beat that no longer exists.
     */
    playerState: jsonb("player_state").notNull().default({}),
    /**
     * `ChatGarmentStore` (contracts/items/garment-instance.ts) — the conversation's
     * GARMENT INSTANCES and their content-hash-deduplicated blueprint snapshots.
     *
     * Chat-WIDE, and one field rather than a table, for one reason: rollback. The
     * whole "another take" guarantee is "one jsonb blob per anchor, restored
     * wholesale", so a scenario field inherits `pre_exchange_scenario` +
     * `rollbackScenario` with zero new snapshot machinery — while a table would
     * need per-exchange row copies of its own. Chat-wide because a garment sits at
     * loci no character owns (`scene`, `wardrobe`, `gone`) and moves between body,
     * hands and room, and because the two live writes are not one transaction:
     * a cross-blob transfer could duplicate or lose a garment on a partial degrade.
     *
     * `{}` (the default and every pre-feature row) parses to the empty, UNSEEDED
     * store, which materializes from `worn_item_ids` + `player_state` on the next
     * state write. Parsed with `parseOr` at the read boundary.
     */
    garments: jsonb("garments").notNull().default({}),
    /**
     * `ChatEnvironment` (contracts/state/chat-environment.ts) — the scene's WIND,
     * PRECIPITATION and enclosure (body-attribute-affordances slice 4). The chat
     * lane's first authoritative weather owner: the continuity extraction leg
     * proposes a typed patch, `applyEnvironmentProposal` commits it, and the
     * affordance adapter reads THIS rather than the narrator's sentence about the
     * sky. Chat-wide like `scene_memory` (one setting for the roster) and on the
     * scenario, so it rides `pre_exchange_scenario` and rolls back for free.
     *
     * Nullable: pre-feature rows are `null`, which the load boundary reads as the
     * empty (indoors, still, dry) environment without a diagnostic.
     */
    environment: jsonb("environment"),
    /**
     * `AffordanceCueState` (contracts/affordances/core/ranking.ts) — what the
     * affordance read has already offered the narrator, and in which band
     * (body-attribute-affordances slice 4; the garment `cues` precedent).
     *
     * It lives beside the state it describes for ONE reason: the affordance read
     * is a pure function of committed state plus this memory, so restoring both
     * from the same rollback anchor is what makes a retake reproduce the identical
     * read. Written when the read reaches the prompt; until then it rides
     * through untouched.
     */
    affordanceCues: jsonb("affordance_cues"),
    /**
     * `SceneState` (contracts/affordances/scene/state.ts) — where the bodies are,
     * how they are configured, what holds them up, and the contact core's
     * active-contact projection HOUSED inside it (romantic-contact-affordances
     * slice 3A; the affectionate integration proof).
     *
     * Chat-WIDE because a scene has no owner: proximity is a fact about a PAIR
     * and a contact spans two bodies, so there is no per-character state row it
     * could sit on without being half a truth. On the SCENARIO for the reason
     * `affordance_cues` is — the physical read is a pure function of committed
     * state plus this placement, so restoring both from the one
     * `pre_exchange_scenario` anchor is what makes "another take" reproduce the
     * identical read instead of resolving against a beat that no longer exists.
     *
     * This column is the PROJECTION; the durable provenance is the
     * `chat_contact_events` ledger, which replays back into exactly this value
     * (`replayContactCommits`). That is what keeps the two from becoming two
     * truths — the projection may always be rebuilt from the events.
     *
     * Nullable: pre-feature rows are `null`, which the load boundary reads as the
     * empty scene (nobody placed) WITHOUT a diagnostic. Anything actually stored
     * crosses `parseSceneState`, which is total and fail-closed on version.
     */
    scene: jsonb("scene"),
    /** SupportingCastMember[] — recurring named side characters. */
    supportingCast: jsonb("supporting_cast").notNull().default([]),
    /** Historical automatic Chat plans; preserved as raw JSON, not read or written by Character Chat. */
    plans: jsonb("plans").notNull().default([]),
    /** The chat-local game clock (the only time model) — one timeline for the roster. */
    clockMinutes: integer("clock_minutes").notNull().default(0),
    /**
     * CalendarStart — the story-calendar anchor for clock_minutes:
     * minute 0 = this date+time. `{}` (the
     * default and every pre-feature row) heals to CHAT_DEFAULT_CALENDAR_START
     * (Jan 1, 8:00am) at the load boundary. Author-editable.
     */
    calendarStart: jsonb("calendar_start").notNull().default({}),
    pendingSkipNote: text("pending_skip_note").notNull().default(""),
    /**
     * The meanwhile pass's one-shot narrator note — composes with
     * pending_skip_note, cleared with it. "" = none pending.
     */
    pendingMeanwhileNote: text("pending_meanwhile_note").notNull().default(""),
    /** Clock minute the meanwhile pass last ran at (the cumulative ≥1-day gate's origin + the job's idempotency CAS). */
    meanwhilePassAtMinutes: integer("meanwhile_pass_at_minutes").notNull().default(0),
    /** SkipRecord[] — player time skips. */
    skipHistory: jsonb("skip_history").notNull().default([]),
    /** The scenario as it stood BEFORE the last exchange — "another take"'s rollback half. */
    preExchangeScenario: jsonb("pre_exchange_scenario").notNull().default({}),
    /**
     * ChatReplyFailure | null — why the LAST exchange produced no reply
     * (contracts/turns/chat-reply-failure.ts). Written when an exchange settles
     * with zero streamed text, nulled by any exchange that settles at all; the
     * client's post-exchange transcript refetch reads it for the failure popup.
     */
    lastReplyFailure: jsonb("last_reply_failure"),
    /**
     * R1: which lane owns this chat's world truth —
     * `legacy_chat` (default; successor not consulted) · `successor_shadow` ·
     * `successor_narrative_view` · `successor_authoritative`. Flipped only
     * through the audited admin route; read through
     * `readChatEngineAuthority`'s fail-closed boundary, never raw.
     */
    engineAuthority: text("engine_authority", {
      enum: ["legacy_chat", "successor_shadow", "successor_narrative_view", "successor_authoritative"],
    })
      .notNull()
      .default("legacy_chat"),
    /** Successor recall routing — orthogonal to the lane (contracts/simulation/authority.ts). */
    successorRagEligibility: boolean("successor_rag_eligibility").notNull().default(false),
    /**
     * The successor branch this chat's world maps onto (null until linked).
     * SET NULL on branch teardown: authority reads then degrade to
     * legacy-lane behavior rather than pointing at a ghost.
     */
    simBranchId: text("sim_branch_id").references(() => simBranches.id, { onDelete: "set null" }),
    /** R3: the sim actor the PLAYER embodies in the linked branch (null = unmapped). */
    simPlayerActorId: text("sim_player_actor_id"),
    /** R3: the sim actor the chat's primary character embodies (null = unmapped). */
    simPrimaryActorId: text("sim_primary_actor_id"),
    createdAt: createdAt(),
    /** Recency anchor for the Chats list; bumped on every exchange. */
    lastMessageAt: timestamp("last_message_at", { withTimezone: true }).notNull().defaultNow(),
    /**
     * The "has something to say" seen-cursor: stamped when the player OPENS
     * the conversation (PATCH {seen}), never by the post-exchange transcript
     * refetch — so a milestone landing mid-visit reads as unseen on the next
     * hub visit and clears on the next open (the unread-badge pattern).
     */
    milestonesSeenAt: timestamp("milestones_seen_at", { withTimezone: true }).notNull().defaultNow(),
    archivedAt: timestamp("archived_at", { withTimezone: true }),
  },
  (t) => [index("character_chats_owner_recency_idx").on(t.ownerId, t.lastMessageAt)],
);

/**
 * Character Chat playtest state. The fixture ID discriminates the payload:
 * archived smoke-test receipts and active authored progress coexist. The owning
 * chat controls visibility and teardown; a fresh run never resets another one.
 */
export const chatPlaytestRuns = pgTable("chat_playtest_runs", {
  chatId: text("chat_id").primaryKey().references(() => characterChats.id, { onDelete: "cascade" }),
  fixtureId: text("fixture_id").notNull(),
  outcome: jsonb("outcome"),
});

/**
 * Chat membership. `memory_group_id`
 * keys this participant's facts/episodes scope (memory groups — D7):
 * "continue our shared history" chats reuse the character's existing group,
 * "fresh start / AU" chats mint a new one — every AU is its own island, and a
 * future group chat keeps each character's memory their own.
 */
export const chatParticipants = pgTable(
  "chat_participants",
  {
    chatId: text("chat_id")
      .notNull()
      .references(() => characterChats.id, { onDelete: "cascade" }),
    characterId: text("character_id")
      .notNull()
      .references(() => characters.id, { onDelete: "cascade" }),
    memoryGroupId: text("memory_group_id").notNull(),
    sort: integer("sort").notNull().default(0),
  },
  (t) => [
    primaryKey({ columns: [t.chatId, t.characterId] }),
    index("chat_participants_character_idx").on(t.characterId),
  ],
);

/**
 * Reusable scenario setups: a nameable
 * premise/outfit/cards/starting-stage bundle, seeded into a new conversation's
 * state exactly the way the scenario modal writes those fields. A small owned
 * table now; `LibraryKind` graduation (sharing/cloning) later if wanted.
 */
/**
 * Per-conversation directed relationship matrix: one row per (chat, from, to)
 * roster pair — the chat analogue of
 * participant_relationships, record-shaped from day one ("A loves B, B secretly
 * resents A" is a data state). NPC↔NPC records are static authored texture in
 * v2 (no pulse, no ratchet — lived shifts reach the narrator via archivist
 * relationship facts); the character→player edge stays on character_chat_state.
 * Authoring is shared-cell (kind/history mirrored across both rows); storage is
 * fully directed. Seeded at creation from character_relationships defaults.
 */
export const characterChatRelationships = pgTable(
  "character_chat_relationships",
  {
    chatId: text("chat_id")
      .notNull()
      .references(() => characterChats.id, { onDelete: "cascade" }),
    fromCharacterId: text("from_character_id")
      .notNull()
      .references(() => characters.id, { onDelete: "cascade" }),
    toCharacterId: text("to_character_id")
      .notNull()
      .references(() => characters.id, { onDelete: "cascade" }),
    /** RelationshipRecord (contracts/relationships/record.ts) — live scalars + texture. */
    record: jsonb("record").notNull().default({}),
    updatedAt: updatedAt(),
  },
  (t) => [primaryKey({ columns: [t.chatId, t.fromCharacterId, t.toCharacterId] })],
);

export const chatScenarioPresets = pgTable(
  "chat_scenario_presets",
  {
    id: id(),
    ownerId: text("owner_id").notNull().references(() => users.id),
    name: text("name").notNull(),
    premise: text("premise").notNull().default(""),
    wardrobeItemIds: jsonb("wardrobe_item_ids"),
    outfit: text("outfit").notNull().default(""),
    outfitExposed: boolean("outfit_exposed").notNull().default(false),
    /** SocialReactionCard[] — same shape as `character_chat_state.active_social_cards`. */
    socialCards: jsonb("social_cards").notNull().default([]),
    /**
     * AuthoredRelationshipRecord (contracts/relationships/record.ts) — the
     * starting player-edge a NEW conversation seeds from this preset: both
     * band picks + kind/history/mask/looming. Replaced the single-vocabulary
     * `starting_stage` (followups ruling 4); applies at creation only, never
     * to a running conversation.
     */
    startingRelationship: jsonb("starting_relationship").notNull().default({}),
    createdAt: createdAt(),
  },
  (t) => [index("chat_scenario_presets_owner_idx").on(t.ownerId)],
);

/**
 * The character-chat transcript (docs/character-chat/). A flat message log per
 * conversation — deliberately isolated from sessions (no turns). Clearing (hard
 * delete) removes the chat row and these cascade; the generated scene images
 * (kind="scene") survive, but their chat-derived prompt text is scrubbed.
 */
export const characterChatMessages = pgTable(
  "character_chat_messages",
  {
    id: id(),
    chatId: text("chat_id")
      .notNull()
      .references(() => characterChats.id, { onDelete: "cascade" }),
    /** Which participant spoke an assistant line (multi-character headroom; null on user lines). */
    /** Stable simulation actor. Independent of the optional Library speaker FK. */
    speakerWorldActorId: text("speaker_world_actor_id"),
    speakerCharacterId: text("speaker_character_id").references(() => characters.id, { onDelete: "set null" }),
    role: text("role", { enum: ["user", "assistant"] }).notNull(),
    content: text("content").notNull(),
    /**
     * Alternate takes on an assistant reply:
     * `{ takes: [{id, content, createdAt}], activeId }`, cap TAKES_CAP. `content`
     * above always mirrors the active take, so transcript reads stay one-column.
     */
    takes: jsonb("takes").notNull().default({}),
    /** Reply metadata (e.g. `{ stopped: true }` when the player cut the stream short). */
    meta: jsonb("meta").notNull().default({}),
    createdAt: createdAt(),
  },
  (t) => [index("character_chat_messages_chat_idx").on(t.chatId, t.createdAt)],
);

/**
 * Rolling background summary for one character chat. One row per
 * (ownerId, characterId): a running prose recap of the transcript OLDER than the
 * verbatim window, plus a **watermark** — the (createdAt, id) of the newest
 * message already folded into `summary`. The chat prompt sends `summary` +
 * every message after the watermark, so memory reaches past the 40-turn window.
 * A detached `chat_summary` job advances the watermark. No row (or a null
 * watermark) ⇒ the chat behaves exactly as before (last-40 verbatim window).
 * Clearing the chat deletes this row alongside the messages.
 */
export const characterChatSummaries = pgTable(
  "character_chat_summaries",
  {
    chatId: text("chat_id")
      .notNull()
      .references(() => characterChats.id, { onDelete: "cascade" }),
    summary: text("summary").notNull().default(""),
    /** (watermarkAt, watermarkId) = the newest message folded into `summary`; both null until the first fold. */
    watermarkAt: timestamp("watermark_at", { withTimezone: true }),
    watermarkId: text("watermark_id"),
    /** Exchanges represented by `summary` — telemetry/debug only, never a correctness input. */
    coveredExchanges: integer("covered_exchanges").notNull().default(0),
    updatedAt: updatedAt(),
  },
  (t) => [primaryKey({ columns: [t.chatId] })],
);
