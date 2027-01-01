import { sql } from "drizzle-orm";
import {
  boolean,
  check,
  foreignKey,
  index,
  integer,
  jsonb,
  pgTable,
  primaryKey,
  text,
  uniqueIndex,
} from "drizzle-orm/pg-core";
import { characters } from "./library";
import { worldChatMembers } from "./simulation-chat";
import { characterChats, characterChatMessages } from "./chat";
import { id, createdAt, updatedAt } from "./columns";

/**
 * Character-chat state (docs/character-chat/state.md). One row per
 * (chatId, characterId) — a multi-character roster holds one row per member:
 * the character's tracked state beside the
 * message window, the rolling summary, and the chat-scoped facts/episodes —
 * the full meter registry, the two relationship axes, optional self-expiring
 * conditions, a dynamic "what's on their mind" note, the starting outfit +
 * exposure, narrative presence + activity recency, and the RAG carry-overs
 * (memory queries, attribute overlays, traces). Chat-WIDE fields — premise,
 * house rules, scene memory/prefs, the story clock — live on `character_chats`
 * (the scenario). A pure CREATE (not an extension of
 * character_chat_summaries) so the migration never hits drizzle's rename
 * prompt and the pulse stays independent of the summary fold. No row ⇒ a fresh
 * stateless chat; the first POST lazily seeds one. Lifecycle: `deleteChat`
 * removes the chat row and everything hanging off it — state rows, transcript,
 * summary, chat memory (D4).
 */
export const characterChatState = pgTable(
  "character_chat_state",
  {
    chatId: text("chat_id")
      .notNull()
      .references(() => characterChats.id, { onDelete: "cascade" }),
    /** Stable world actor or ordinary Library id. The DB binds exactly one FK for each lane. */
    characterId: text("character_id").notNull(),
    libraryCharacterId: text("library_character_id").references(() => characters.id, { onDelete: "cascade" }),
    worldActorId: text("world_actor_id"),
    /**
     * Snapshot of the ChatState as it stood BEFORE the last exchange's drift +
     * fan-out applied — the rollback
     * target for "another take". Overwritten each exchange; `{}` ⇒ none.
     */
    preExchangeState: jsonb("pre_exchange_state").notNull().default({}),
    /** Record<string,number> — the full meter registry, carried verbatim (seeded from initialMeters()). */
    meters: jsonb("meters").notNull().default({}),
    /**
     * The story minute (`character_chats.clock_minutes`) the stored `meters`
     * hold at — the origin elapsed-time drift integrates from, so a read at one
     * clock never moves them twice. Every writer stamps it; NULL is only a row
     * written by a writer that predates the column, and it holds at the first
     * clock it meets. The migration that added it backfilled each existing row
     * from its chat's clock.
     */
    metersAtMinutes: integer("meters_at_minutes"),
    /**
     * The story minute the character last actually came out of sleep (an
     * `asleep` condition's end, or a routine sleep window a catch-up crossed).
     * Sleep pressure escalates from it; NULL ⇒ no sleep on record, so the
     * pressure curve assumes the routine was kept. Pressure itself is never
     * stored.
     */
    lastSleepEndedAtMinutes: integer("last_sleep_ended_at_minutes"),
    /**
     * −100…100, the FEELING axis toward the player persona (was `affinity`) —
     * volatile, moved by the reaction pulse. Seeded from the authored
     * `playerRelationship` record at band midpoints.
     */
    regard: integer("regard").notNull().default(0),
    /** 0…100, the KNOWLEDGE axis — a slow ratchet (moments + time), never down. */
    familiarity: integer("familiarity").notNull().default(0),
    /** Familiarity gained this scene (the ratchet's per-scene budget); resets on a time skip. */
    familiaritySceneGain: integer("familiarity_scene_gain").notNull().default(0),
    /**
     * RelationshipTexture (contracts/relationships/record.ts) — the authored
     * kind/history/mask/looming texture beside the two scalar columns; together
     * they form the directed relationship record.
     */
    relationshipRecord: jsonb("relationship_record").notNull().default({}),
    /** ActiveCondition[] — optional light texture, self-expiring on clockMinutes. */
    conditions: jsonb("conditions").notNull().default([]),
    /** 1–3 sentences: "what's on their mind" — the cheap dynamic continuity note (pulse-written). */
    mindNote: text("mind_note").notNull().default(""),
    /** ChatPulseTrace — last-exchange debug trace for the state-tools modal; parsed defensively. */
    lastPulseTrace: jsonb("last_pulse_trace").notNull().default({}),
    /**
     * Record<string,string> — the meter bands last surfaced as a "just shifted" beat,
     * `{ meterId: band }`. The anti-repetition
     * gate diffs current bands against this so an unchanged state never re-fires a beat.
     */
    surfacedCues: jsonb("surfaced_cues").notNull().default({}),
    /**
     * string[] — equipped library item-definition ids, seeded from the active
     * outfit preset. With `outfitPresetId`, this is the wardrobe: narration and
     * exposure read these items. An empty list is not a text outfit. Unknown
     * coverage stays covered, and a known empty set is bare.
     */
    wornItemIds: jsonb("worn_item_ids").notNull().default([]),
    wardrobeKnown: boolean("wardrobe_known").notNull().default(false),
    /** The active outfit preset id. "" means none selected. */
    outfitPresetId: text("outfit_preset_id").notNull().default(""),
    /** Retained historical text. The wardrobe does not read it, and the Character sheet has no free-text field. */
    outfit: text("outfit").notNull().default(""),
    /** Retained historical flag. Coverage is derived from the equipped items. */
    outfitExposed: boolean("outfit_exposed").notNull().default(false),
    /**
     * string[] — the chat archivist's memory-retrieval queries for the NEXT turn,
     * mirroring the session director's `memoryQueries`.
     * Produced post-turn, consumed at the next prompt build to seed RAG recall.
     */
    memoryQueries: jsonb("memory_queries").notNull().default([]),
    /**
     * AttributeValue[] — persisted narrative attribute overlays that EVOLVE over a chat:
     * the attribute proposer merges `source:"narrative"`
     * overlays here (inherent traits guarded), and the prompt builder resolves them on top of
     * the authored base. Distinct from the transient condition overlays (render-time only).
     */
    attributeOverlays: jsonb("attribute_overlays").notNull().default([]),
    /**
     * TraitValue[] — persisted narrative TRAIT overlays that evolve over a chat:
     * the archivist proposes `source:"narrative"` trait
     * shifts only at relationship milestones, clamped one band from the authored value and
     * guarded to `developable` traits; the prompt builder resolves them on top of the
     * authored traits so a bounded personality arc becomes visible/editable, not implicit drift.
     */
    traitOverlays: jsonb("trait_overlays").notNull().default([]),
    /**
     * VoiceExemplar[] ring (cap 5): a few distinctly in-voice
     * lines the character actually said, one picked per exchange by the archivist — rendered
     * as a "How you sound" few-shot past the events-only summary horizon. Capped; rolls back
     * with the pre-exchange snapshot like the other rings.
     */
    voiceExemplars: jsonb("voice_exemplars").notNull().default([]),
    /**
     * ChatMemoryTrace — last-turn RAG debug: what was retrieved + extracted this
     * exchange, for the dev inspector. Parsed defensively.
     */
    lastMemoryTrace: jsonb("last_memory_trace").notNull().default({}),
    /**
     * string[] — the character's unfinished business: ≤3 short phrases the
     * archivist re-emits in full each exchange (resolved loops
     * fall off naturally). Rendered as an "Unfinished business" state line, shown in the
     * relationship panel, and read by the "has something to say" derivation.
     */
    openLoops: jsonb("open_loops").notNull().default([]),
    /**
     * RelationshipSample[] ring (cap ~200): `{at, clockMinutes, affinity, stage}`
     * appended by the finalizer when affinity moved or the stage crossed — the sparkline.
     */
    relationshipHistory: jsonb("relationship_history").notNull().default([]),
    /**
     * Milestone[] (append-only, capped): first exchange, stage changes (both
     * directions), strong card-driven reactions, player-marked moments — each
     * `{at, kind, label, messageId?}`.
     */
    milestones: jsonb("milestones").notNull().default([]),
    /**
     * Narrative presence: "present" = sharing the
     * player's scene; "away" = offstage living their life (no memory legs; their
     * meters drift on the shared clock like everyone's, and their routine — sleep,
     * wash — plays out as they catch up). The ONLY location-like state chat tracks; the
     * roster panel is the manual override, the archivist confirms transitions.
     */
    presence: text("presence", { enum: ["present", "away"] }).notNull().default("present"),
    /**
     * Where an AWAY member is, as a phrase — never a location entity:
     * written by the archivist's
     * presence read on an away transition and refreshed by the meanwhile pass;
     * rendered in the ensemble's away/salient lines. A PRESENT member with a
     * non-empty whereabouts "just returned" — the tail renders a one-turn
     * came-from license, then it clears.
     */
    whereabouts: text("whereabouts").notNull().default(""),
    /**
     * Consecutive exchanges without this character being mentioned, acting, or
     * being spoken to (activity recency): 0 = active this exchange; ≥ the quiet
     * threshold compresses their prompt blocks to tier 2.
     */
    quietExchanges: integer("quiet_exchanges").notNull().default(0),
    /**
     * CallbackEntry[] ring: episode refs already offered as
     * an unprompted "remember when" cue, plus the chat-clock minute each fired — the
     * anti-repeat memory behind the cadence gate. Capped (CHAT_CALLBACK_HISTORY_CAP);
     * rolls back with the pre-exchange snapshot like the rest of the state.
     */
    callbackHistory: jsonb("callback_history").notNull().default([]),
    /**
     * ChatFeelingState (engine/chat-feeling.ts): the
     * persistent feeling (label + derived intensity + cause, exchange-decayed) and
     * the bruise (damped positive regard gains after a betrayal at high regard).
     * One jsonb blob so shape growth is never a migration; parsed defensively.
     */
    feeling: jsonb("feeling").notNull().default({}),
    /**
     * SelfieEntry[] ring: recorded selfie sends (request/offer
     * + chat-clock minute) — the unprompted-offer cooldown's memory. Capped; rolls
     * back with the pre-exchange snapshot like the rest of the state.
     */
    selfieHistory: jsonb("selfie_history").notNull().default([]),
    /**
     * ChatDrive[]: the character's runtime drives —
     * authored wants seeded from `profile.drives` plus play's `progress`/`revealed`/
     * `resolved`. The drive prompt law and the archivist's driveUpdates read/write it.
     */
    drives: jsonb("drives").notNull().default([]),
    /**
     * `BodySurfaceState` (contracts/state/body-surface.ts) — this character's
     * per-body-location surface wetness (body-attribute-affordances slice 4):
     * fixed-point levels with the story minute they last changed and what wet
     * them, drying lazily on the story clock (the garment-condition precedent).
     *
     * PER CHARACTER, so it lives here rather than on the scenario — one head of
     * hair belongs to one person. Extraction-proposed and clamped by the reducer;
     * it rides `storedChatStateSchema`, so "another take" restores the soaking
     * along with everything else. Nullable: pre-feature rows read as dry.
     */
    bodySurface: jsonb("body_surface"),
    updatedAt: updatedAt(),
  },
  (t) => [
    foreignKey({
      name: "chat_state_world_member_fk",
      columns: [t.chatId, t.worldActorId],
      foreignColumns: [worldChatMembers.chatId, worldChatMembers.actorId],
    }).onDelete("cascade"),
    check("chat_state_character_identity", sql`num_nonnulls(${t.libraryCharacterId}, ${t.worldActorId}) = 1
      and ${t.characterId} = coalesce(${t.worldActorId}, ${t.libraryCharacterId})`),
    primaryKey({ columns: [t.chatId, t.characterId] }),
  ],
);

/**
 * Observer-scoped visual memory: what ONE observer has noticed about ONE
 * subject's recognizable features, and when the narrator last said it out loud.
 *
 * Scoped to the chat MEMORY GROUP rather than the chat, by the owner ruling that
 * governs every other chat memory: "continue our shared history" reuses the
 * group and therefore retains recognition, while a fresh/AU conversation mints a
 * new group and starts as strangers. `viewpoint_id` is the observer — the chat
 * owner's user id in this lane, the successor's actor id later — and it is on the
 * primary key precisely so observer A's memory can never appear in observer B's
 * read.
 *
 * TWO GENERATIONS, one row. `features` is the memory as of the last applied
 * exchange and `applied_message_id` names that exchange's prompting message;
 * `features_before` is the state it advanced FROM. A retake re-runs the same
 * prompting message id, so the store hands back `features_before` and recomputes
 * from the identical pre-exchange memory — which is what makes "retake does not
 * double-increment notice or mention counts" true without an event ledger.
 *
 * The two jsonb columns hold `VisualMemoryState`
 * (contracts/affordances/recognition/visual-memory.ts) and cross the trust
 * boundary through `parseOr` in `visual-memory-store.ts`; a corrupt blob heals to
 * "this observer has noticed nothing" rather than costing a turn.
 */
export const chatVisualMemory = pgTable(
  "chat_visual_memory",
  {
    memoryGroupId: text("memory_group_id").notNull(),
    viewpointId: text("viewpoint_id").notNull(),
    subjectId: text("subject_id").notNull(),
    features: jsonb("features").notNull().default({}),
    featuresBefore: jsonb("features_before"),
    appliedMessageId: text("applied_message_id"),
    updatedAt: updatedAt(),
  },
  (t) => [primaryKey({ columns: [t.memoryGroupId, t.viewpointId, t.subjectId] })],
);

/**
 * NARRATOR VISUAL CUE STATE (the cue-state
 * contract in contracts/visual-state/cue-state.ts): for ONE observer and ONE
 * subject, when each repeat family was last in view and when the narrator last
 * said it.
 *
 * A SEPARATE table from `chat_visual_memory`, deliberately. The two records are
 * disjoint by construction — memory holds what an observer could recognize,
 * this holds everything recognition refuses (a rolled sleeve, a posture, an
 * occupied hand) — and keeping them apart is what stops a transient body-language
 * fact from ever reaching the recognition floor, the cap, or the decay law.
 * Sharing the memory row's columns would also have made the two-generation
 * shuffle below unsound: two upserts against one row in one exchange, and the
 * second sees an `applied_message_id` the first already stamped.
 *
 * The key and the retake law are otherwise identical to
 * `chat_visual_memory` — memory group, observer, subject; `cues` is the state as
 * of the last applied exchange, `cues_before` the state it advanced from, and
 * `applied_message_id` the exchange guard that decides which one a load returns.
 *
 * Both jsonb columns hold `VisualCueState` and cross the trust boundary through
 * `parseOr` in `visual-cue-store.ts`; a corrupt blob heals to "nothing has been
 * seen yet" rather than costing a turn.
 */
export const chatVisualCues = pgTable(
  "chat_visual_cues",
  {
    memoryGroupId: text("memory_group_id").notNull(),
    viewpointId: text("viewpoint_id").notNull(),
    subjectId: text("subject_id").notNull(),
    cues: jsonb("cues").notNull().default({}),
    cuesBefore: jsonb("cues_before"),
    appliedMessageId: text("applied_message_id"),
    updatedAt: updatedAt(),
  },
  (t) => [primaryKey({ columns: [t.memoryGroupId, t.viewpointId, t.subjectId] })],
);

/**
 * The chat lane's DURABLE CONTACT LEDGER (romantic-contact-affordances — the
 * affectionate integration proof): every `ContactLifecycleCommit` an exchange
 * produced, stamped with the exchange that produced it.
 *
 * The ruled law is **durable event/action provenance plus a versioned
 * active-contact projection captured in the chat's retake snapshot — never
 * prompt-local**. This table is the provenance half; `character_chats.scene`
 * (the `SceneState` riding `ChatScenario`, and therefore `pre_exchange_scenario`)
 * is the projection half. Nothing about what is touching may live only in a
 * rendered prompt, which is what the lane had before this: a sentence.
 *
 * ## Retakes
 *
 * `guard_message_id` is the exchange guard (`promptMessageId ?? assistantMessageId`)
 * — the same key `chat_visual_memory` and both rollback anchors take, so the
 * whole exchange rolls back to one boundary. "Another take" restores the
 * projection through `pre_exchange_scenario` and DELETES this guard's rows
 * (`deleteChatContactEventsForGuard`) before the new take re-runs the leg, so a
 * regenerated exchange leaves one ledger entry per thing that happened rather
 * than one per attempt. The guard FK also CASCADES, so deleting a message takes
 * its contact provenance with it — the same trade `chat_visual_memory` makes,
 * and the right one: an exchange that no longer exists cannot go on justifying
 * what is touching.
 *
 * ## Why the idempotency key is (chat, event ref, sequence)
 *
 * One lane event can commit SEVERAL contacts at once: `contactCommitEvents` puts
 * the ends that freed a surface pair ahead of the start that claimed it, and
 * every one of them carries the same `ContactEventRef`. So the event ref alone
 * cannot be unique. `sequence` is the commit's index within that event's commit
 * list, which a retried write re-derives identically — the same event replayed
 * produces the same (event_ref, sequence) pairs and conflicts harmlessly instead
 * of duplicating the ledger.
 *
 * `payload` is the serialized commit, carried verbatim: this table records what
 * happened, it does not interpret it (`chat-contact-events.ts` hands the blob
 * back as `unknown` and leaves the shape to the contact core's own parser).
 */
export const chatContactEvents = pgTable(
  "chat_contact_events",
  {
    id: id(),
    chatId: text("chat_id")
      .notNull()
      .references(() => characterChats.id, { onDelete: "cascade" }),
    /** The exchange guard — the retake key (`chat_visual_memory`'s precedent). */
    guardMessageId: text("guard_message_id")
      .notNull()
      .references(() => characterChatMessages.id, { onDelete: "cascade" }),
    /** The contact core's `ContactEventRef` for the lane event this commit belongs to. */
    eventRef: text("event_ref").notNull(),
    /** This commit's index within that event's commit list — the second half of the idempotency key. */
    sequence: integer("sequence").notNull(),
    /**
     * The `ContactLifecycleCommit` discriminant. `contact_continued` is in the
     * vocabulary and never written: an unchanged held contact across ten
     * exchanges is ONE start, not ten rows. Naming it anyway keeps a later
     * decision to record holds a data change rather than a migration.
     */
    kind: text("kind", {
      enum: ["contact_started", "contact_updated", "contact_continued", "contact_ended"],
    }).notNull(),
    /** The contact this commit is about (`ContactId` — derived, so a replay reproduces it). */
    contactId: text("contact_id").notNull(),
    /** The story-clock minute the commit landed on (`ChatScenario.clockMinutes`). */
    storyMinute: integer("story_minute").notNull(),
    /** The serialized `ContactLifecycleCommit`. Never interpreted here. */
    payload: jsonb("payload").notNull(),
    createdAt: createdAt(),
  },
  (t) => [
    uniqueIndex("chat_contact_events_event_sequence_unique").on(t.chatId, t.eventRef, t.sequence),
    // The retake delete's index — one exchange's rows, by the guard it hangs on.
    index("chat_contact_events_chat_guard_idx").on(t.chatId, t.guardMessageId),
    // The reader's order (createdAt, then sequence within one event).
    index("chat_contact_events_chat_created_idx").on(t.chatId, t.createdAt),
  ],
);

/**
 * The chat lane's DURABLE ROMANTIC-PERMISSION LEDGER (owner rulings settled
 * 2026-08-04): every `RomanticPermissionEvent`
 * a producer committed — a future NPC-side grant/denial/withdrawal decision, or
 * an audited developer override — stamped with the exchange that produced it.
 *
 * The branch is the CHAT (`branchId == character_chats.id`, ruled): character
 * chat has no separate branch entity, so branch-local means chat-scoped rows
 * behind a cascade FK. There is deliberately NO stored projection column — the
 * active projection (current standing grants) is a pure fold over these rows,
 * computed on read (`foldRomanticPermissionProjection`), so a retake that
 * prunes rows restores the projection by construction.
 *
 * ## Retakes
 *
 * `guard_message_id` is the exchange guard (`promptMessageId ?? assistantMessageId`)
 * — the same key `chat_contact_events` and both rollback anchors take, so the
 * whole exchange rolls back to one boundary. "Another take" DELETES this
 * guard's rows (`deleteChatPermissionEventsForGuard`) beside the contact
 * ledger's prune, unconditionally, so a discarded reply's grant, denial, or
 * withdrawal cannot survive into the replacement take. The FK CASCADES, so a
 * hard-deleted message takes its permission provenance with it.
 *
 * NULLABLE, unlike the contact ledger's guard, for exactly one case: a
 * developer override recorded while the chat has no messages yet has no
 * exchange to hang on, and refusing it would make an empty chat untestable.
 * Production NPC events always set it.
 *
 * ## Why the idempotency key is (chat, event ref, sequence)
 *
 * One producer call can commit several events at once (both directions of a
 * mutual grant, a denial beside a withdrawal), all sharing one event ref —
 * `permission-reply:<assistantMessageId>` for NPC-decision events,
 * `permission-override:<eventId>` for developer overrides (namespaces disjoint
 * from the contact ledger's `contact:`/`contact-reply:`). `sequence` is the
 * event's index within that call's list, re-derived identically by a retry, so
 * a replayed write conflicts harmlessly instead of duplicating the ledger —
 * and the conflict is then VERIFIED against the stored row's content, exactly
 * as the contact append does.
 *
 * `payload` is the serialized `RomanticPermissionEvent`, carried verbatim: this
 * table records what happened, it does not interpret it
 * (`chat-permission-events.ts` hands the blob back as `unknown` and leaves the
 * shape to the permission contracts' own parser). The typed columns beside it
 * (`kind`, `source_kind`, the direction pair, `scope`) are queryable copies for
 * the verified-conflict judgment and the dev inspector, never a second truth.
 */
export const chatPermissionEvents = pgTable(
  "chat_permission_events",
  {
    id: id(),
    chatId: text("chat_id")
      .notNull()
      .references(() => characterChats.id, { onDelete: "cascade" }),
    /** The exchange guard — the retake key. Null ONLY for pre-message developer overrides. */
    guardMessageId: text("guard_message_id").references(() => characterChatMessages.id, { onDelete: "cascade" }),
    /** The producer call's ref (`permission-reply:…` / `permission-override:…`). */
    eventRef: text("event_ref").notNull(),
    /** This event's index within that call's event list — the second half of the idempotency key. */
    sequence: integer("sequence").notNull(),
    /** The `RomanticPermissionEventKind` discriminant. */
    kind: text("kind", {
      enum: ["granted", "attempt_denied", "withdrawn", "relationship_revoked", "developer_overridden"],
    }).notNull(),
    /** Which authority produced it. `relationship_transition` is reserved — no producer yet. */
    sourceKind: text("source_kind", {
      enum: ["npc_decision", "relationship_transition", "developer_override"],
    }).notNull(),
    /** Who may attempt the contact (the directional key's first half). */
    permittedActorId: text("permitted_actor_id").notNull(),
    /** Whose authoritative side authored the event (the directional key's second half). */
    grantingTargetId: text("granting_target_id").notNull(),
    /** The exact scope. Always `romantic_touch` today; stored as the string it is. */
    scope: text("scope").notNull(),
    /** The story-clock minute the event landed on (`ChatScenario.clockMinutes`). */
    storyMinute: integer("story_minute").notNull(),
    /** The serialized `RomanticPermissionEvent`. Never interpreted here. */
    payload: jsonb("payload").notNull(),
    createdAt: createdAt(),
  },
  (t) => [
    uniqueIndex("chat_permission_events_event_sequence_unique").on(t.chatId, t.eventRef, t.sequence),
    // The retake delete's index — one exchange's rows, by the guard it hangs on.
    index("chat_permission_events_chat_guard_idx").on(t.chatId, t.guardMessageId),
    // The reader's order (createdAt, then sequence within one event).
    index("chat_permission_events_chat_created_idx").on(t.chatId, t.createdAt),
  ],
);

/**
 * The NPC reply-scene DECISION ENVELOPE — one row per persisted assistant
 * message that ran the reply-scene leg. Movement commits and EMPTY outcomes
 * need durable
 * identity as much as contact rows do: a trigger miss, a degraded classifier
 * call, and an all-rejected proposal set are tombstones the retry/reuse logic
 * reads, not absences it re-runs — the same assistant reply is never
 * reclassified into different authority.
 *
 * This table is the TRACE. There is deliberately no best-effort
 * `lastSceneDecisionTrace` field on the chat: the dev inspector reads the
 * newest non-pruned envelope instead, so the record it explains is the record
 * the transaction actually committed.
 *
 * ## The retake guard
 *
 * (chat_id, assistant_message_id) is UNIQUE — the assistant message IS the
 * retake guard. Concurrent first writers race on this key: one wins, and a
 * loser whose envelope is not canonical-byte-equivalent fails closed
 * (`chat-npc-scene-envelope.ts` owns the guarded transaction). "Another take"
 * deletes this row unconditionally beside the `pre_exchange_scenario`
 * restoration, and both FKs CASCADE so a hard-deleted reply (or chat) takes its
 * decision record with it — the same backstop `chat_contact_events` has.
 *
 * ## What the columns pin
 *
 * `reply_hash`/`digest_hash` tie the decision to the exact persisted reply
 * bytes and the classifier digest it read; `base_scene_hash`/
 * `result_scene_hash` fingerprint the pre/post scene projections so replay can
 * prove what the decision saw and what it left. `payload` carries the bounded
 * parsed-slot outcomes, grounded spans/hashes, gate-drop reasons, normalized
 * ordered actions (the actual committed scene intents, not only the model
 * candidates), resolver outcomes, contact-row references, and model/latency
 * telemetry — parsed at the read boundary, never trusted.
 */
export const chatNpcSceneDecisions = pgTable(
  "chat_npc_scene_decisions",
  {
    id: id(),
    chatId: text("chat_id")
      .notNull()
      .references(() => characterChats.id, { onDelete: "cascade" }),
    /** The assistant reply this decision is about — the retake guard. */
    assistantMessageId: text("assistant_message_id")
      .notNull()
      .references(() => characterChatMessages.id, { onDelete: "cascade" }),
    /** sha256 hex of the exact persisted reply bytes (utf8). */
    replyHash: text("reply_hash").notNull(),
    /** sha256 hex of the canonical classifier digest; "" when no digest was assembled (trigger miss). */
    digestHash: text("digest_hash").notNull(),
    /** The decision-output schema version this envelope was produced under. */
    schemaVersion: integer("schema_version").notNull(),
    /** `shadow` (no authority granted) versus `authority`. */
    mode: text("mode", { enum: ["shadow", "authority"] }).notNull(),
    /** The post-settle story-clock minute, truncated ONCE for the whole envelope. */
    storyMinute: integer("story_minute").notNull(),
    /** All three are durable tombstones — an empty outcome is as idempotent as a commit. */
    status: text("status", { enum: ["trigger_miss", "degraded", "evaluated"] }).notNull(),
    /** Exact fingerprint of the post-settle scene the decision resolved against. */
    baseSceneHash: text("base_scene_hash").notNull(),
    /** Exact fingerprint of the projection the decision left behind. */
    resultSceneHash: text("result_scene_hash").notNull(),
    /** `NpcSceneDecisionPayload` — bounded, parsed defensively at the read boundary. */
    payload: jsonb("payload").notNull(),
    createdAt: createdAt(),
  },
  (t) => [
    // The retake guard AND the first-writer race's arbiter: one decision per reply.
    uniqueIndex("chat_npc_scene_decisions_assistant_unique").on(t.chatId, t.assistantMessageId),
    // The inspector's newest-envelope read.
    index("chat_npc_scene_decisions_chat_created_idx").on(t.chatId, t.createdAt),
  ],
);
