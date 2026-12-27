# Tracked state

What a conversation carries between exchanges: the per-character state row and the
chat-wide scenario, the boundary a retake rolls back to, the persistent emotional weather,
and the character's drives. The systems that hang off individual fields have their own
pages — [wardrobe.md](wardrobe.md), [scene-memory.md](scene-memory.md),
[plans.md](plans.md), [body-state.md](body-state.md).

## The two stores

Tracked state is **split in two**: what belongs to
ONE character lives on their state row; what belongs to the CONVERSATION lives on the
chat row as the shared **scenario**.

**Per character** — one `character_chat_state` row per **(chat, participant)**, PK
`(chat_id, character_id)`: the full meter registry, `meters_at_minutes` (the story
minute those values hold at) and `last_sleep_ended_at_minutes` (the last real sleep on
record — both in §Elapsed-time meter drift), the two relationship axes
(relationship-model v2: `regard` −100..100, the volatile feeling axis; `familiarity`
0..100, the moments+time ratchet with its
`familiarity_scene_gain` budget — trickle capped at `acquainted`, archivist facts push
past it, reset on a time skip) plus the authored `relationship_record` texture
(kind/history/`presented` mask/looming — `contracts/relationships/record.ts`),
self-expiring conditions (`heated`/`afterglow` are the pulse's own — see
[../contracts/meters.md](../contracts/meters.md) §Graded arousal physiology),
the `mindNote`, the **structured wardrobe**
(`worn_item_ids` — the worn item-definition ids seeded from the active preset; `outfit_preset_id`
— which named look is on; `wardrobe_known` distinguishes an explicitly empty
equipped set from unknown equipment; see [wardrobe.md](wardrobe.md)), the anti-repetition `surfacedCues` bands, the RAG carry-overs (`memoryQueries`,
`open_loops` — the archivist's ≤3 "unfinished business" phrases, re-emitted in full each
exchange so resolved loops fall off); persisted narrative `attributeOverlays`;
persisted narrative `trait_overlays` (bounded personality
evolution: `source:"narrative"` trait shifts the archivist proposes only at relationship
milestones, clamped one band from the authored value, guarded to `developable` traits —
resolved on top of the authored traits at prompt build, editable/rollback-safe); the
`voice_exemplars` ring (≤5 distinctly in-voice lines the
archivist picks ≤1 of per exchange, each entry carrying the `sourceMessageId` of the
assistant message it was copied from — null on entries written before provenance
existed — so editing or deleting that message can remove the exemplar it produced;
rendered as the "How you sound" few-shots past the
events-only summary horizon; `lastMemoryTrace.characterSlip` is the one-turn
character-consistency corrective);
`lastPulseTrace` / `lastMemoryTrace`), the relationship arc (`relationship_history` — a
≤200 sample ring `{at, clockMinutes, regard, band, familiarity}` appended when either
axis moved; `milestones` — ≤100 of
`first_exchange` / `stage_up` / `stage_down` / `familiarity_up` / `strong_reaction` / `player_marked`),
`callback_history` (the memory-callback anti-repeat ring ≤20 — see [initiative.md](initiative.md) §Memory callbacks),
`body_surface` (per-body-location surface wetness, marks and deposits — see [body-state.md](body-state.md)),
`feeling` (the persistent feeling + bruise — see §Emotional weather), `selfie_history`
(the selfie-send ring ≤20 behind the offer cooldown — see [images.md](images.md) §Selfies), `drives` (the
runtime desires & secrets — see §Drives), and `presence`/`quiet_exchanges`
([multi-character.md](multi-character.md) §Multi-character).

**Chat-wide** — the **scenario** on `character_chats` (`ChatScenario`;
`loadChatScenario`/`saveChatScenario` in `engine/chat-state/store.ts` and `seedChatScenario`
in `engine/chat-state/seed.ts`,
seeded at creation from the PRIMARY's profile — premise from `playerRelationship.note`,
house rules from their own cards — then preset-overlaid and author-owned): the
`premise`, the SETTING-wide `active_social_cards` (one rule set for every member —
per-character divergence rides character **tags** flipping the reaction, never
per-character rule lists), `scene_auto` (`"off" | "milestones"` — text with headroom,
never a boolean), `scene_model`, `scene_memory` (the accumulating narrator-imagined
setting — see [scene-memory.md](scene-memory.md)), `environment` (the scene's weather; see
[body-state.md](body-state.md)), `scene`
(jsonb, migration 0093 — the scene/body-relations
owner's `SceneState`: posture, coarse proximity/facing, support, and the housed
active-contact projection; chat-wide because proximity is a fact about a pair; parsed by
the scene module's own total `parseSceneState`, absent ⇒ empty scene; the durable
provenance is the `chat_contact_events` ledger — the projection is its replayable cache,
gated by `CHAT_CONTACT_ACTIONS`; its sibling `chat_permission_events` ledger (migration
0096, `CHAT_ROMANTIC_PERMISSION`) carries the directional `romantic_touch` grants with NO
stored projection at all — the standing-grant state is folded on read from the
guard-pruned rows, see [physical-legs.md](physical-legs.md)), `supporting_cast` (recurring named side characters — see
[supporting-cast.md](supporting-cast.md) §Supporting cast), `plans` (tracked commitments
that come due on the story clock — see [plans.md](plans.md)), the time model (`clock_minutes` — **one** story timeline
for the whole roster; away members never fork it, and their meters drift on it like everyone's;
`skip_history` ring ≤50; one-shot `pending_skip_note`; one-shot **`pending_meanwhile_note`**
+ **`meanwhile_pass_at_minutes`** — the meanwhile pass's narrator line and its
cumulative-gate origin / idempotency CAS, migration 0050), the **story-calendar anchor**
(`calendar_start` jsonb, migration 0049 — minute 0 of the chat =
this date+time; `parseChatCalendarStart` reads the column default `{}` — no anchor
authored yet — as `CHAT_DEFAULT_CALENDAR_START` = Jan 1, 8:00am without a diagnostic, and
heals a malformed row to it with `parse.boundary_failed`; author-editable via
`ChatStateEdit.calendarStart` from the clock card, and
rebasing is safe because nothing stores derived dates), and `pre_exchange_scenario`
(the rollback anchor's chat-wide half).

## One-on-one conversation state

Character Chat keeps conversation mode separate from the participants' presence and from the
evidence in any one turn. **None** means no exchange is established. **Active** preserves the
current topic through transcript context; silence or movement alone calls for no speech.
**Paused** retains an interrupted exchange without resuming it on re-entry. Verified separation
pauses an active conversation; direct address or a recognizable answer can resume it when the
speaker is present. A movement destination does not resolve where the NPC went.

The bounded live projection in `character_chats.conversation_state` keeps only the latest genuine,
attributable pending question and its remaining story-turn window. The window includes the next
three accepted story turns. A recognized answer, explicit end, new question, or expiry clears or
replaces it. The deterministic read accepts explicit address and supported, attributable response
forms; an ambiguous question, bare answer, or nonverbal beat is not affirmative evidence.

The state and its single undo point are separate from transcript prose and from general
`ChatScenario` author edits. The receipt names the exact committed reply and prompting row.
Conditional settlement prevents stale or duplicate commits. An in-place rerun or regenerate starts
from the last surviving committed story turn before its target. Display-only take selection leaves
the committed story state alone. Purely out-of-character beats and incomplete or failed replies do
not consume the window.

## The story clock

The calendar derivations are pure in
`contracts/turns/chat-clock.ts` (`chatGameTime`/`timeOfDayFor`/`formatStoryMoment`/
`chatMomentLabel` over `lib/clock.ts`'s Date-backed `resolveGameTime` — real month
lengths, leap years, true weekday alignment). **Time-model constants**:
`CHAT_TICK_MINUTES = 1` (one exchange ≈ one story minute — skips are the
primary time mover); meters, conditions and plan windows all run on those story
minutes, and only the feeling decays per exchange.

Beside the scenario the chat row also
carries `milestones_seen_at` (migration 0043) — the marker seen-cursor
([initiative.md](initiative.md) §Initiative), stamped on conversation open, deliberately outside `ChatScenario`
(it is a UI cursor, not fiction state — never snapshot/rolled back).

`upsertChatState` is the **one** state-row column-list source shared by the guarded
(mid-exchange) and unguarded (author-edit) writers; `editChatState` is ONE patch surface
over both stores (`ChatStateEdit` — per-character fields write the target's row,
chat-wide fields write the scenario) and `chatStateSnapshot(state, scenario)` in
`engine/chat-state/readout.ts` merges
them back into the client's back-compat snapshot shape. State is inspected/edited
through the per-character **Character sheet** and the chat-wide **Scenario** modal
([ui/conversation.md](../ui/conversation.md)).

Finalization and per-member settlement use the focused owners described in
[post-turn.md](post-turn.md) §Finalization owners.

## Elapsed-time meter drift

Meters move with story time on the shared clock, never per message. The one path is
the pure `driftChatState` (`engine/chat-state/time.ts`): it integrates a character's
meters from `metersAtMinutes` to the clock it is handed and re-stamps them there.

- **Lazy and idempotent.** Integration is closed-form over the interval, so a second
  read at one clock changes nothing and a catch-up in many small steps lands where one
  large step does. The state routes (`GET …/state`, the participant state read) catch
  up without persisting, so an unread character reads as caught up.
- **Where it materializes.** An exchange catches every roster member up to the ticked
  clock before the pulse and persists the result; a time skip does the same at the
  skipped-to clock. A stamp ahead of the clock never integrates backwards.
- **Presence-independent.** An away member's meters drift exactly as a present
  member's; presence gates only what reaches narration. The skip's scene-boundary half
  (familiarity scene-budget reset, feeling softening, rhythm dress) stays with present
  members (`skipChatMember`).
- **Laws.** Each meter declares its law in `contracts/meters/registry.ts` — linear
  approach at a per-story-hour rate, or proportional approach by half-life — and
  `applyMeterDrift` integrates both through the shared fixed-point kernel
  (`@/lib/fixed-point`) Worlds' body substrate uses; law and rate per meter
  match the Worlds registry, trait-personalized by `personalizeMeters`. One step is
  exact to within `METER_DRIFT_STEP_PRECISION` (two 1/10 000 units), so an interval
  split into n steps agrees with one step to within n of it.
- **Pieces.** An interval is cut wherever one of the character's conditions begins or
  ends and at every routine crossing; `integrateChatMeters` integrates each piece under
  the conditions standing through it.
- **Sleep.** A standing `asleep` condition (matched by label, however it began), or a
  crossed routine sleep window, holds
  the energy reserve instead of letting it drain and credits the time slept —
  simulation-core's `deriveSleepCredit`, +0.09 per story hour, never past 0.95. Credit
  accrues as the sleep is integrated, so a night caught up in one step or many lands on
  the same reserve, and conditions expire only after their interval is integrated, so a
  sleep read after it ended still credits once. Sleep that ends inside the interval —
  an `asleep` condition or a crossed routine window — sets `lastSleepEndedAtMinutes`:
  real sleep, as opposed to merely reaching a scheduled wake time.
- **Routine on time off the scene.** A time skip, and any catch-up of an away
  character, also crosses the character's routine (`contracts/turns/chat-routine.ts`):
  each window of their sleep routine it spans is sleep, held and credited like an
  `asleep` condition, and each self-care point it passes lands there — a wash sets
  hygiene to 0.95 at its window's end (simulation-core's `rhythmSelfCareEffects`), and
  drift resumes from that point. Windows belong to the day they start on, on the chat
  calendar, weekday masks honored. An away member catching up reaches the same meters as
  a present member skipping the same interval, and a stamp moving past a crossing means
  it is never credited twice. A present member on an ordinary exchange crosses nothing:
  talking through bedtime earns no sleep. A skip landing inside a present member's sleep
  window wakes them there; an away member sleeps on.
- **Routine defaults** (owner ruling 2026-09-27). A schedule with no typed `sleep`
  window sleeps 23:00–07:00 — the same window its sleep pressure assumes. A schedule
  with no typed `wash` window washes once per story day, as that day's main sleep
  window ends: of the sleep windows beginning that day, the longest (ties: the
  earliest), so a night and a nap earn one wash, after the night. A typed window of
  that kind replaces the default; a row whose start equals its end is no window at all
  and neither yields a crossing nor replaces a default; a row with no kind never has an
  effect; `meal` has no default and restores nothing (meals belong to the body-needs
  work).
- **Routine complexity.** The selected authored-complexity budget and hard expansion
  bound is 64 distinct rows. Eight windows for each weekday plus eight shared windows
  provides headroom for detailed routines; it is a capacity tradeoff, not a claim that
  every legitimate profile fits. Profile parsing removes only exact duplicates (including
  kind, weekday mask, and outfit preset); distinct overlapping rows retain their authored
  meaning. Create, schedule edits, and clone-to-library imports enforce the limit.
  Oversized stored schedules remain fully readable and their rows remain editable until
  reduced to the budget.
  A time skip with any oversized roster schedule returns an explicit conflict before
  writing the shared clock or any member state. Each authored-routine lookup considers
  at most 64 distinct rows over the capped interval.
- **Indexed routine effects.** Catch-up groups self-care landings by story minute and
  kind, so duplicate effects at the same timestamp do not credit twice. Sleep crossings
  and condition boundaries split meter integration; weekday masks and start-day
  ownership continue to apply across midnight.
- **Energy read.** The reserve is read against the character's circadian sleep pressure
  through the one derived-read path (`readChatMeters`, [../contracts/meters.md](../contracts/meters.md)
  §Reads). The server consumers holding a `ChatState` call it through
  `chatMeterReads(state, scenario, profile)` — the prompt state slice (primary and
  ensemble members), the surfaced-cue bands (the finalize fold and the opening beat),
  the snapshot's `meterReads` and emotion chip, the image cut. Two call
  `readChatMeters` directly with the same context: the chat list, which reads raw
  state rows, and the state tools, which re-read the author's edited meters in the
  browser.
  Pressure is derived at the read's clock and never stored; it escalates from
  `lastSleepEndedAtMinutes` once the character stays up past their normal waking span,
  and with no sleep on record assumes the routine was kept.
- **Collapse.** When a catch-up leaves the energy read at its floor (reserve − pressure
  ≤ −1), the character collapses into sleep: a self-expiring `asleep` condition from that
  minute for eight story hours (`CHAT_COLLAPSE_SLEEP_MINUTES`), integrated like any
  sleep, with no extra debuff on waking. With no sleep on record there is no witnessed
  wakefulness, so collapse cannot trigger.
- **Catch-up bound.** One integration covers at most the latest seven story days of
  its interval (`CHAT_METER_CATCH_UP_MAX_MINUTES`); every adopted law has settled well
  before that.
- **Unstamped state.** A fresh seed, an author's meter edit, and a rollback anchor
  written before the stamp existed carry `null`: those values hold at the first clock
  they meet, and persisting one stamps the chat's clock as of that write.
- **Feeling stays per exchange.** Emotional weather is not elapsed-time physiology: it
  decays per exchange (`decayExchangeFeeling`, for members in the exchange) and over
  skips by its own steps (§Emotional weather).
- **A standing condition can suspend or accelerate one meter's drift.** `integrateChatMeters`
  takes the conditions covering the interval: `suspendsMeterDrift` holds a meter still (the
  pulse's own `heated` condition holding `arousal`, so an ongoing intimate scene doesn't
  visibly cool mid-scene) and its sibling `heatedHygieneDriftMultiplier` instead scales
  hygiene's own rate while `heated` stands (the real-life-timing hygiene cost — see
  [../contracts/meters.md](../contracts/meters.md) §Graded arousal physiology and §Hygiene
  cost of an intimate scene). Small, named predicates rather than a general framework: a
  future standing effect adds its own clause to one of them, not a second mechanism.
- **The skip is one write.** The advanced scenario and every member's post-skip row
  commit in one transaction (`persistChatTimeSkip`); a failure changes nothing, so the
  clock never stands past a member left at the old boundary. The garment reconcile for
  a rhythm re-dress runs after it and may fail on its own.

## Retake rollback boundary

A retake is a roster-wide transaction boundary, not a primary-character convenience.
Every `(chat_id, character_id)` row carries its own `pre_exchange_state`; the shared
scenario carries `pre_exchange_scenario`. Before a regenerate or accepted rerun drifts
anything, the pipeline restores every roster member from that same exchange boundary.
After settle, each member's new state and its next rollback anchor use the same
prompt-message existence guard. This covers the full stored state — meters and the story
minute they hold at (so a retake re-integrates the discarded take's interval), relationship
axes and history, conditions, feeling, drives, wardrobe, memory queries, open loops,
milestones, callbacks, presence and whereabouts — so a discarded group take cannot survive
through a non-primary row.

`loadPreExchangeState` is three-valued: a recorded `{}` is the
**first-exchange sentinel** (no prior state → the regenerate re-seeds from the
authored defaults, exactly as the live first exchange did), a real state rolls back to
it, and a **missing** row degrades to no-rollback with `chat_state.snapshot.missing`.
`loadPreExchangeScenario` treats `{}` the same way (keep the live scenario).

Only the latest exchange can be rerun in place — its reply as sole successor, or no
successors at all when the reply never persisted (a failed stream; the failure-popup
retry). The no-successor rerun restores nothing: that exchange never settled, so the
live state is already the pre-exchange state and the stored anchor belongs to the
exchange before it. Reaching farther back requires a conversation branch because one
snapshot cannot reconstruct every intervening state; the API rejects that request
before transcript mutation with `rerun_requires_branch`.

The persistence owners are `chat-state/store.ts` for full-row reads and writes,
`chat-state/snapshots.ts` for pre-exchange anchors and rollback, `chat-state/edit.ts`
for explicit edits, and `chat-state/surface-transfer.ts` for atomic transfer settlement.
Guarded writes retain the prompting-message predicate; unguarded manual writes remain
separate. Transfer settlement locks that message before writing, passes one transaction
handle to both sides and their actual rollback anchors, and upserts each distinct
character before its targeted snapshot update.

## Emotional weather

Emotional weather (owner rulings 2026-07-11) is three layers over the meter-derived mood,
all in the pure `engine/chat-feeling.ts`:

- **Persistent `feeling`** (`character_chat_state.feeling` jsonb): the pulse proposes a
  label (the locked 11-label `EmotionLabel`) + cause when an exchange lands a beat that
  should persist; intensity derives deterministically from the curve's move (the model
  never numbers, same contract as `playerAct`). It decays **per exchange** (≈6–7
  exchanges from full), softens more slowly over time skips (`CHAT_FEELING_SKIP_STEPS` —
  moments barely dent it, days clear it), and a `"neutral"` proposal explicitly clears
  it (the pulse sees the standing feeling in its prompt, so resolution is informed). In
  the prompt it **composes** with the meter mood descriptor (ruled: baseline weather +
  the front passing through — "subdued and withdrawn right now — and deeply sad about
  the broken promise") on the Current-state line and the response-shape mood pin.
- **Regard momentum**: `scaleRegardDelta` modifies the curve's move — the standing
  feeling biases magnitude (ruled: damped, valence × intensity × ±10% max, amplifying
  deltas that agree with the feeling and damping those that fight it — hard-capped so
  hurt→worse-reads→more-hurt cannot spiral); a **warmth streak** (consecutive rising
  samples in `relationship_history`) compounds gains up to ×1.5; a **bruise** — a
  strong drop landing at warm-or-better regard — halves gains for ~10 exchanges
  (ruled). A classified **`apologize`** act (an interaction concept distinct from
  `reassure`: comfort is not repair) that isn't disliked halves
  the bruise's remaining life. A scaled nonzero delta never rounds to zero, the ±5
  clamp is re-applied last, and the trace records `regardScale` + the applied feeling
  for the state tools.
- **Reply pacing** (UI-only, `lib/chat-pacing.ts` + `use-chat-exchange.ts`): the
  client holds the "…" bubble before revealing streamed tokens — cold regard ≈700ms,
  the middle ≈250ms, warm none; a standing dark feeling adds ≈500ms, a bright one
  trims; capped at 1.2s and purely presentational (tokens buffer, nothing is lost;
  any held text flushes on settle/stop/failure). The snapshot carries `feeling` to
  the client for this.

Rollback-safe like everything else: `feeling` rides `storedChatStateSchema`, so
"another take" restores the pre-exchange weather exactly.

## Drives (desires & secrets)

The character's motive force
(owner rulings 2026-07-11): ≤3 authored wants on `profile.drives`
(`contracts/personality/drives.ts` — `want`/`why`/`secrecy: open|guarded|secret` +
an optional `revealBand`), seeded into `character_chat_state.drives` (migration
0035) with runtime `progress`/`revealed`/`resolved`.

- **Prompt law** (`buildDrivesSection`, volatile tail): open drives steer; `guarded`
  never volunteers (comes out only if asked/earned); a `secret` below its reveal
  band is **protected with a full lie license** (ruled) — scoped hard: "the lying is
  for THIS secret only; in everything else you are as honest as you ever are". The
  default gate for an unbanded secret is **familiarity ≥ familiar** (ruled); at/above
  the gate the block flips to an invited reveal ("a big beat — don't force it").
- **Archivist field** `driveUpdates`: progress/reveal/resolve on existing drives,
  matched by exact `want` (the prompt lists them, secrets marked); a degraded
  archivist keeps prior drives. A newly-revealed secret lands a **`secret_shared`
  milestone** (panel glyph ❖, and a prime memory-callback boost); the
  spoken reveal files as an ordinary extracted fact (ruled — no special wiring).
- **Panel** (ruled): the Relationship panel's "What they want" lists open wants +
  revealed secrets only; guarded/unrevealed drives stay invisible until play
  surfaces them. State tools/`ChatStateEdit` expose the full set (inspector-grade).
- **Authoring**: the character forge's profile leg drafts
  drives (concept-led, **≤1 secret** — ruled; `groundDrives` validates reveal
  bands against the band vocabulary and demotes extra secrets to `guarded`); the
  editor's Disposition tab carries the **"Desires & secrets" card**
  (`components/characters/drives-editor.tsx` — want/why/secrecy + a reveal-gate
  picker on secrets). Forge-the-rest fills drives **additively up to the 3-cap**
  (ruled — authored drives never change); a Disposition re-draft re-derives them
  wholesale ([authoring/in-sheet-forge.md](../authoring/in-sheet-forge.md)).

## Private activity receipt

The ordinary single-character Chat pipeline admits one identified adult
human persona and one adult human character. A present, private arrangement
requires explicit player staging. The first pass conservatively excludes
supporting casts, authored shoots, other roster members and uncertain
presence. A missing wardrobe read cannot establish bare feet. A live contact,
incapacity or intoxication in the drunk band blocks onset. The wardrobe and
the saved, applicable `feet.smell` enum supply physical evidence. Changing
preferences cannot change that evidence. Narrative overlays are excluded.

The [activity history](../engine/activities.md#two-participant-activity-history)
belongs to the conversation, persona and character. Each action has an
ordered pair of roles. Within the exchange lock, the server prepares a
decision before streaming and commits its receipt in the successful guarded
assistant insert. The existing JSONB metadata accepts this optional field
without a migration or backfill. The transcript strips it in SQL. An
unreadable receipt blocks new grants. API edit and delete guards protect
decision replies, including endings. The server checks the original player
lines supporting a grant even after a later quiet turn. Gaps, moves and
changed or missing evidence close the open activity. A failed or partial
reply supplies no new grant.

Another take uses the same receipt and re-renders its direction. A new safety
veto can expire authority. Editing and rerunning the player input discards
the old reply and starts from the preceding committed receipt. Browsing
other takes cannot change the decision. The pulse, archivist and permission
extractor have no write access to these outcomes. No state is projected
into shared memory groups or Worlds by this mechanism.

### Versioned evidence for natural conversation

The server test harness exercises this path behind the natural activity
release gate. The existing JSONB receipt gains an optional versioned
`proof`. No schema migration or backfill is needed. Older unverified
receipts cannot authorize a natural answer. The fallback reader also
rejects open authority from the new format.

The server records the selected persona, ordered roles and action in the
history. Each supporting exchange identifies the prompt, reply, trace and
active take, with a content fingerprint for each message. Privacy,
position and the listener's evidence of an interest have separate sources.
Changing rooms can remove access without erasing a disclosure. An open
activity keeps at most 32 exchanges, including quiet turns. It expires
instead of dropping the oldest evidence and proceeding on an incomplete
record.

The invitation itself sets the optional private `awaitPlayerRequest`
flag. This prevents another unsolicited offer without attributing an
answer to the player. An unresolved answer closes the window before
streaming. Voluntary completion after verified agreement or a verified
revision of an ask-first rule can clear the flag.
The flag cannot grant permission or clear either participant's refusal.

After streaming, the writer locks the chat and evidence rows, compares
the original revision and dependencies, and saves a complete decision
with its reply in one transaction. A stale retake cannot replace the
displayed reply or settle derived state. A changed take cannot answer
the committed question. A stop closes the preceding grant before narration,
including when generation fails and the failed prompt is later deleted.
Only a fresh, verified request can establish another agreement.

The private receipt stays out of the transcript, take responses, exports,
recap and recall. Editing a player source for a protected reply retracts
any prior shared extraction without refiling it. Error logging at the
reply, edit and API boundaries omits database query parameters.
