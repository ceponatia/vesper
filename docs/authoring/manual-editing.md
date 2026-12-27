# Manual editing

Every entity has a full manual editor — the forge review UI *is* the editor. AI-entered values are
visually marked (`source: "creation"` versus `"manual"`) until touched; provenance is already in
the data model.

## Owns / does not own

This page owns manual editing and the character suggestion review boundary. The creation brief,
original concept capture and the first-Forge auto-apply rule belong to
[character-forge.md](character-forge.md). Image generation and reference-image approval belong to
[../ui/library.md](../ui/library.md).

## The character editor

The section registry owns placement, generation scopes and section detail counts:

- **Profile** contains identity and biography.
- **Appearance** contains body configuration and physical attributes. The registry-driven picker
  shows applicable attributes with explicit empty values, preserving sparse storage. Species and
  subtype changes seed their body defaults; anatomy toggles control the applicable attribute rows.
- **Voice & manner** contains voice notes, voice anchors, dialogue examples and expression or
  bearing attributes.
- **Personality** contains personality and intimate-disposition prose, desires and secrets,
  traits, disposition tags, preferences and social-reaction cards. Intimate disposition reaches
  narration only in an intimate scene. Trait edits carry manual provenance.
- **Outfit** contains named outfit presets and pending garment suggestions.
- **Relationships** contains the character's starting relationship toward the player and saved
  links to other library characters. The latter keep their dedicated replace-set save operation.
- **Schedule** sits immediately before Portrait Studio. Select **Every day** or specific weekdays,
  then set **From** and **Until** in story time. An earlier end is on the next day, and the activity
  belongs to the day it starts. Each row describes what the character is doing and where, with an
  optional activity kind and outfit preset. Character Chat uses these entries as context and for
  supported time-skip effects; the entries do not move characters automatically.
- **Portrait** opens Portrait Studio. **Chat** contains narrator choice and the chat entry point.
  Narrator choice joins the character's ordinary authoring save queue.

## Activity preferences

Use **Personality** on a character or **Profile** on a persona. Enter the
chronological age first. For an eligible adult, selecting the broad interest
is enough to save it. Expand the optional controls to set a different response
for one activity or role. Set a limit explicitly to rule out participation.
Clearing the interest removes the whole selection, including its exceptions.

These settings describe the character privately. They convey no standing
agreement. See [authored interests](../contracts/state.md#authored-interests-on-both-sheets)
for eligibility, sharing and storage.

## Reviewing character suggestions

- **Fill in blanks** fills absent values in the current section. **Rewrite section** can propose
  changes to authored values within that section. **✦ Forge** opens the
  [whole-character creation-brief dialog](character-forge.md#the-creation-brief).
- Completion, section rewrites, Forge regeneration and portrait-derived attributes return a
  reviewable proposal. The author draft stays unchanged until an explicit acceptance. The first
  Forge on a still-blank character applies directly unless it includes a structured
  activity preference or a degraded result
  ([character-forge.md](character-forge.md) §The first Forge applies directly); any author edit
  made meanwhile, including one made while that run is in flight, turns it into an ordinary
  proposal instead.
- The review displays before and proposed values, with independent choices per change. Attributes
  and traits compare by id; provenance-only differences do not request an approval. Results with
  no changes show a short notice without adding a pending review. Review actions remain disabled
  until browser hydration completes and any competing browser version is resolved.
- Changes made during generation or review survive. A proposal changes only fields that differ
  from its original snapshot. Conflicting values require an explicit choice between the current
  and proposed value before acceptance can proceed.
- Rejecting a proposal changes no authored value. Review later keeps the proposal pending.
  Saving, changing tabs and starting another generation never accept an earlier proposal.
- Portrait generation and portrait-derived completion pause while suggestions await review. The
  author accepts or rejects those suggestions first, so an unresolved proposal can neither enter
  a portrait implicitly nor be mistaken for saved character content.
- Ordinary saved-character edits autosave during generation and while proposals wait. Explicit
  saves and narrator-model changes share the same serialized write queue. A successful save
  settles the submitted draft even if the server normalizes it or returns fields in a different
  order. Newer edits and incomplete Schedule entries remain in the editor; a failed save
  never clears the unsaved indicator.
- Acceptance shows a brief, non-blocking success toast. The editor has no persistent accepted
  panel or undo control. The underlying undo receipt remains stored; materialized outfit item ids
  join it even when the save completes after leaving the editor.
- Pending reviews, decisions and the undo receipt persist with the owner-scoped server run. The
  browser retains a bounded cache for fast recovery, while another signed-in browser can resume
  the same pending run or review without starting another model call.

## Recovering character generation

- Full Forge, missing-detail completion, section rewrites and portrait-derived suggestions create
  an owner-scoped `character_authoring` job. Its request id is the idempotency key; duplicate starts
  converge on the same row before admission or provider work. The row keeps immutable input,
  operation and section, lifecycle, result or error, retry lineage, proposal revision and decision.
- Capacity, admission and stale-source refusals are browser records rather than durable runs. They
  say that generation did not start. Retryable refusals restart the immutable request through the
  start endpoint; source conflicts direct the author to review current saved inputs and start again.
  Dismissing a browser-only refusal never calls a run endpoint.
- Returning to the character page — on this browser or another signed-in one — reads the saved
  runs and projects each server proposal into the saved character. Reload and resume never start a
  model call. A failed run offers explicit **Retry generation**, which creates a new run linked to
  the same root and immutable source; **Dismiss** records the decision on the server.
- Retry is single-flight per logical root. The browser installs the pending child synchronously,
  and the server coalesces concurrent active children under the owner-scoped job admission lock.
  A refused retry remains visible with its error. Detached completion merges into the latest run
  payload, so an abandonment or dismissal recorded during execution remains authoritative.
- Accept, Reject and Undo compare both the proposal revision and the saved character's authoring
  revision inside one transaction. Acceptance uses a three-way merge against the run's immutable
  base, so unrelated edits survive and overlapping edits require an explicit choice. Provider work,
  including suggested-item embeddings, runs before database locks are taken.
- The API returns at most the newest 25 runs for a surface, and malformed stored payloads are
  omitted with a diagnostic instead of breaking the editor.
- Browser storage is a bounded read cache. If it is unavailable, the editor reports the temporary
  loss of cached status and refreshes from server authority when the connection returns.

## Recovering ordinary edits

- Authored values and narrator choice persist under an account-and-character browser key separate
  from suggestions. Each record stores the server baseline and its `updatedAt` version. Leaving
  the page keeps authorized queued writes and their recovery record alive; a failed save never
  clears that record. An acknowledgment clears only the exact stored snapshot it saved.
- Loading an unchanged authored snapshot resumes retained edits. Publish and portrait-only
  version changes advance the baseline without replacing authored values. Changes to authored
  fields open
  **Review recovered edits**, with the same per-field three-way choices and an independent
  narrator choice. **Use saved version** explicitly discards those recovered edits. Competing
  browser tabs offer the latest browser record, separate recovery copies, or the saved character.
  Until recovery is resolved, Save and Duplicate are disabled and the save bar states
  **Resolve recovered edits to save** without marking unsaved edits as saved.
- Saved-editor PATCH sends `expectedAuthoringRevision`. The server locks the owned row, compares
  its content version, and performs item materialization and the character write in one
  transaction. A stale version returns `409 character_conflict` with the current owned character
  before creating any items. The database advances this revision only when `name`, `profile`, or
  `tags` changes; portrait pointers, publication state, and narrator choice cannot create false
  authoring conflicts. Omitted preconditions preserve ordinary PATCH semantics for other callers;
  a no-op leaves the version unchanged. Item embedding refresh runs after the transaction commits.
- Save acknowledgments reconcile into the latest draft. Newer edits stay dirty; returned outfit
  item ids and completed suggestions converge without repeated item submission. Per-suggestion
  acknowledgments keep an in-flight discard discarded while retaining other completed garments. Browser storage
  failures keep the in-memory draft available and show a notice to keep the page open until saved.

## Publishing playable appearance

- **Save** preserves edits; **Publish**, to its right, prepares the current saved
  character for the appearance helper. The server checks the owned character’s
  authoring revision before recording Publish. Publish does not change library
  visibility or gate game entry.
- Publish records a private background job keyed to selected appearance facts and
  the wording recipe. It survives leaving the editor. A startup sweep resumes
  queued jobs; an interrupted paid claim is not resubmitted blindly. A failed or
  obsolete result cannot overwrite current facts.
- DeepSeek Flash chooses among short, approved descriptions of selected stable
  features. The job does not receive the full character sheet or current outfit.
  The stored result is separate from ordinary character reads and copies.
  One-on-one chat uses it only for matching visible facts; otherwise the turn
  sends selected field values. Neither turn nor game entry awaits generation.

## Revision-bound portrait actions

- Generate portrait and Complete using portrait join the editor's serialized save queue. A click
  during autosave first shows the saving phase and then submits one generation action using the
  exact acknowledged authoring revision; a local in-flight guard prevents duplicate submissions.
- The server reserves the owned row's revision and accepted inputs in a short transaction before
  job and budget admission or provider work. It claims the per-owner job slot before the image
  guard can consume daily budget. No database lock spans a provider call. An avatar job records the
  revision and immutable character snapshot it reads.
- Portrait completion names both the displayed image id and the saved authoring revision. The
  server binds the run to the portrait's exact content hash and an appearance-input fingerprint,
  refuses a changed portrait or relevant appearance fact before model spend or review, and derives
  its proposal from the reserved server snapshot rather than a client-supplied draft.
- Portrait review shows the inspected image, resolved model and prompt version, timing, and literal
  per-field evidence with a localized image region. High-confidence, clearly visible observations
  start selected. Weak, uncertain, occluded, and out-of-frame observations start on **Keep my
  current value**. Heritage and natal sex are excluded, and teeth require direct visible support.
- The durable run distinguishes proposals, supported matches, and failed reads. Accept, Reject,
  Keep current, and Undo evidence decisions are stored against the resulting proposal revision;
  retry lineage and safe failure codes remain available across browsers.

## Outfit presets

`profile.outfits` replaces the older single `defaultOutfit`: named looks `[{id, name, items}]`,
the first being the default. Legacy `defaultOutfit` rows lift into a single "Everyday" preset in
the profile schema's preprocess — a lazy migration, since writers only write `outfits` and zod
key-stripping drops the dead key on the next save.

Helpers in `contracts/world/profile.ts`: `resolveOutfitPreset` (named-or-default, unknown ids
degrade), `outfitItems`, `outfitPresetByName`, and `withItemsInDefaultOutfit` (the forge append).
The forge outfit leg drafts the default preset, with `matchOutfitAgainstLibrary` underneath.

Schedule rows may carry `outfitPresetId` for rhythm auto-dress (`rhythmOutfitPatch` in
`engine/chat-state/time.ts` re-dresses on chat time-skips), and the chat archivist's outfit tracking maps
"changes into her work clothes" onto the preset via `matchOutfitPresetInText` — conservative: an
exact name, or a name plus an outfit word.

## The item editor

The item editor header carries **✦ Draft from description**, the classify seam extended into
authoring. `POST /api/items/draft` proposes category, layer, wearer, color and opacity, **explicit
coverage with carve-outs**, a headwear **hair-occlusion override** when the description clearly
departs from the type default, and the three sensory lines from name and description. The server
grounds every proposal against the registries (`groundItemDraft` in
`server/api/item-classify.ts` — unknown ids drop per field, coverage explodes to the explicit-id
convention, intimate locations are filtered, a hair-occlusion band survives only for headwear and
only when it differs from the subtype default), and the client fill-merges **empty fields only**
into the unsaved form (`mergeItemDraft`, `lib/items/draft-merge.ts`), so the SaveBar stays the
review step. It is stateless: nothing is written server-side.

For headwear the editor shows a **Hair occlusion** select beside the type: "Use type default"
names the band the type resolves to and clears the override; `none` / `partial` / `full` store one
([../contracts/items/README.md](../contracts/items/README.md) §Hair occlusion). Changing the
category clears it with the subtype, and the save drops it on any non-headwear category.

## Per-value narrator glosses

`narratorGuidance` ([../contracts/attributes.md](../contracts/attributes.md)): authoring one is a
registry data edit in the attribute's category file, never a migration.

Glosses are **sparse by design** — gloss only members that are ambiguous or game-calibrated
(`cheesy`, `feral`, `heady`); self-evident ones (`average`, `clean`) stay bare, and exhaustive
glossing is rejected because it bloats prompts back toward list-shipping.

Keep a gloss short (≈≤12 words), in the trait-band hint voice — sensory or behavioral cues the
narrator can show, not dictionary definitions — and **orthogonal**, covering only its own
attribute's dimension. In-dimension ordinal context like "slimmer than lean" is fine;
"tall-reading" in a frame gloss is an entangled-vocabulary bug to fix in `allowedValues`.

One authored string serves three consumers: read-side prompts render it inline beside the value,
`describeConstraint` shows it to the forge per choice, and the attribute picker surfaces it as the
option or chip tooltip.
