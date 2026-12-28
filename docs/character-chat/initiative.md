# Initiative & memory callbacks

A character can reach out when the player reopens a conversation or
bring up a shared moment unprompted. The gated activity pilot also
checks for a natural pause during an ordinary exchange.

## During an ordinary solo exchange

The [activity pilot](state.md#versioned-evidence-for-natural-conversation)
uses the same narrator request as any other turn. The release gate stays
closed while independent language coverage is evaluated. There is no
timer, background message, or separate inference call.

- The NPC can learn a disclosed interest only from the present speaker.
  A private thought, the persona editor and shared history cannot
  establish it. A correction removes that knowledge. An explicit request
  to be asked first suppresses unsolicited proposals until the speaker
  revises it. A direct request still needs its own answer.
- At a fresh break, such as the credits rolling after a film, the host
  checks presence, privacy, position, access and conflicts. It leaves an
  existing question or decision alone. A pause is neither a position nor
  evidence of bare feet. Returning attention to the film and reaching a
  later break can create another opportunity if the NPC chose to wait.
  Repeating the pause cannot. After an unanswered or deferred invitation,
  the NPC leaves the next request to the player. Changing the subject
  does not record a refusal.
- The role-specific choice considers motive, preferences, temperament,
  relationship and the participant's own experience. Attraction stays
  unknown. Continuing the film is a valid outcome. A refusal survives a
  new opportunity. The person who declined may reopen the subject.
- An immediately attributable reaction to the completed event belongs to
  its speaker. Completion alone records familiarity. No reaction is
  assigned to the listener. An intervening topic or competing question
  leaves an ambiguous “I liked that” unbound.
- An invitation needs visible scope and a separate answer and start.
  Ordinary scene observations keep the normal dialogue, pulse, memory
  and wardrobe path. Touch remains subject to its own contact checks.
  Continue and the pickup strip do not create new opportunities.

## Contextual decisions in the ideal-reader harness

The [route replays](../../apps/web/src/server/engine/chat-contextual.int.test.ts)
exercise ordinary solo sends with scripted interpretations and a fake
narrator. They test how the game uses a reading. They cannot measure a
language model's ability to produce that reading. The production
`contextualPilot()` supplies nothing. No client field or environment
setting enables the harness.

### What the reader sees

- The host identifies one adult human player persona and one adult human
  NPC. It supplies the committed message and its content version, presence,
  visible objects and holders, shared disclosures, an outstanding question
  and any verified proposition, including its phase and condition.
- The [reader](../../apps/web/src/contracts/turns/chat-contextual-reader.ts)
  selects at most six preceding lines, each capped at 512 characters.
  Marked thoughts, OOC spans and NPC narration drop out of history.
  The reader has no access to private plans, interest scores, unrelated
  memories or the character sheet.
- An interpretation has up to 32 ordered observations with exact UTF-16
  spans in a message of at most 8,192 characters. Each distinguishes
  actor, speaker, audience, channel and whether the event is current,
  attempted, conditional, historical or hypothetical. Invalid spans,
  foreign IDs, stale versions and reader failures yield no positive
  evidence. Optional scripted controls use the same validation.
- The [registry](../../packages/simulation-core/src/contracts/contextual-chat.ts)
  covers sharing tea, playing cards and helping with a box. Each has one
  corresponding object. The fixture explicitly supplies access, permission,
  NPC interests, any matching goal and task conflicts. Silence about an
  object supplies no evidence of access.

### How a choice becomes visible

- The [resolver](../../packages/simulation-core/src/lib/contextual-chat.ts)
  separates the player's physical actions from their statements about the
  NPC. It records who learned a preference, its source and corrections.
  Completion alone says nothing about enjoyment. Feedback needs the
  immediately preceding completion.
- An ordinary beat can prompt an offer after a disclosure or a change in
  availability. Confidence, regard, mood, fatigue, goals and knowledge
  affect the comparison with waiting. Occupation, a due plan, a competing
  question or an existing commitment can take precedence. The receipt
  records the opportunity even when the character waits. Another message
  ID alone cannot renew it. The player can make a new direct request.
- A protected speech act binds speaker, audience, proposition, activity,
  phase and conditions. The character has two invitation phrasings per
  activity. Only the selected line, alone or with one approved framing
  sentence, proves the act. A changed scope or contradictory addition
  cannot settle it.
- A response like “Sure” needs a single verified open offer. The supported
  condition is waiting until after dinner. Satisfying it, starting and
  finishing each require separate turns. An unanswered offer expires.
  A stop cancels before onset or interrupts after onset. Either preserves
  an object already picked up.

### Persistence and recovery

The private `contextual` field uses the existing reply metadata and
[versioned exchange proof](state.md#versioned-evidence-for-natural-conversation).
It adds no table, backfill or shared memory. The transcript omits it.
The proof covers at most 32 consecutive exchanges. At the bound the host
closes open authority and defers a new decision. Missing or edited sources,
a changed active take and stale scene inputs cannot authorize a transition.
The writer checks the same rows under lock before committing the selected
reply and state together. A clear withdrawal closes the preceding receipt
before streaming, including when the narrator returns no text.

A retake renders the saved choice without a reader call. A rerun starts
from the surviving predecessor. Preview, reload and take browsing never
invoke the planner. The ordinary Chat clock, read paths, optional Activity
drafts, contact rules and Worlds authority retain their existing owners.

## Initiative (the character reaches out first)

The pickup strip carries **"Let {who} start ✦"**, which runs a `continue`-kind
exchange with `initiative: true`. The server builds the cue
(`buildInitiativeCue`, `engine/chat-initiative.ts`): reach out FIRST, with her
own material, plus a restraint clause — one beat, end on something answerable,
never narrate the player.

Two standing rules bound it. Generation stays **player-tapped, never background**,
and the hub marker never reads the wall clock. And what the gap meant comes from
the pending skip note, never from real elapsed time.

The opener is an ordinary continue exchange: the clock ticks, the archivist is off
(the opening path), and lock/guard semantics are unchanged. The pulse is skipped
**except** when the opener-selfie license armed, where it runs **opener-scoped**.

### What the cue draws on

- **Near plans lead** — an imminent commitment ("is tonight still on?") or the cold
  open after being stood up — then top open loops and unresolved non-secret wants.
  Withheld secrets never leak into the cue; the drives tail law owns them
  ([state.md](state.md) §Drives).
- **The "a life meanwhile" license.** Instead of a separate life-event agent, the cue
  invites ONE small concrete thing from her life since, skip-aware — zero extra model
  calls, exactly as grounded as the narrator already is. It carries the **supporting
  cast** as material (the sister is who she'd have seen), and when the meanwhile pass
  left a `pending_meanwhile_note` for this gap that note **leads the material and the
  license switches to "pick your ONE meanwhile beat from it — never invent a different
  meanwhile"**: improvisation yields to canon.
- **The unseen shift.** The cue names what just shifted between them, read through a
  one-column `loadMilestonesSeenAt` on initiative beats.
- **The daily rhythm** (`profile.schedule` authoring — see
  [authoring/profile-leg.md](../authoring/profile-leg.md)), rendered as one compact line
  (`formatScheduleRhythm` — "mornings: waiting tables at the Dockside Café; evenings:
  sketching at the pier") grounding the life-meanwhile license, so "just got off shift"
  beats draw on authored routine instead of invention.
- **The comms-when-apart register** — a `*Name: …*` texted opener when the fiction has
  them apart.
- **The opener selfie** — see [images.md](images.md) §Selfies (the opener arm).

### The hub marker and its seen-cursor

The hub's "has something to say" derivation (`GET /api/chats`) is read-time-pure.
An **imminent or just-missed PLAN outranks open
loops** (`planHubReason` over the chat's `plans` + `clock_minutes` — a
commitment coming due is the strongest pull); with no near plan the top open
loop leads, and with no loops the reason is the **newest
milestone unseen since the player last opened the conversation**
(`unseenMilestoneReason`, `contracts/relationships/history.ts` —
`first_exchange` never fires it).

"Seen" is the `character_chats.milestones_seen_at` cursor (migration 0043), stamped
**only on conversation open** (`PATCH …/:chatId {seen: true}`, fired by the page's mount
effect) — deliberately not by the transcript GET, which refetches after every exchange
and would mark each milestone seen the instant it lands. So a milestone
landing mid-visit lights the hub marker on the next visit and clears on the
next open (the unread-badge pattern). The `?say=1` banner does not require
open loops: a loop-less tap runs the full initiative opener.

## Memory callbacks

Fused recall is input-relevance-only, so shared history never resurfaces on its own —
without a cue the character could never say "remember when…" unprompted. The
memory-callback cue is one low-frequency, one-turn tail line:

- **Gate first, cost second** (`chat-callback.ts` `chatCallbackEligible`, pure): real
  player turns only, at most once per `CHAT_CALLBACK_MIN_GAP_MINUTES` of chat clock
  (10 exchanges of ticks — a time skip naturally re-opens eligibility), and only on a
  **lull**: suppressed by a first exchange, a pending skip note, a scene change, an
  intimate beat (cue or arousal floor), a sensory-focus block, or a character question
  the player is mid-answering. No regard-band gate (owner ruling 2026-07-11) — the
  band picks the wording, not the eligibility.
- **Selection** (`chat-memory.ts` `retrieveChatCallback` → pure `selectChatCallback`):
  one embedding of the input + one query over episodes ≥8 exchanges old
  (`callbackEpisodeCandidates`, each carrying its similarity to the input). Scoring
  prefers **old**, **milestone-marked** (joined by `source_message_id` — an exchange
  that minted a `player_marked`/`strong_reaction`/band-crossing milestone is a
  *moment*), and **topic-distant** — candidates at/above the echo ceiling are dropped
  outright (recall would surface them anyway; a callback is a tangent). Used refs
  never repeat (`callback_history`, burned at offer time so "another take" rolls the
  burn back with the snapshot and the retake gets the same opportunity).
- **Render** (`chatCallbackLine`, volatile tail, lowest priority): one optional aside
  worded by regard band — warm bands get nostalgia, the middle a plain remembering,
  cold bands a pointed edge ("a point to make, a wound … never warmth you don't
  feel"). Always droppable: the scene in motion outranks the memory.
- **Degradation**: any retrieval/embedding failure ⇒ no line +
  `chat_memory.callback.failed` (warn) — an ordinary turn, never a failed reply.
