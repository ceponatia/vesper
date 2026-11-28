# Identity packs (derived face crops)

A character's **identity pack** records which bytes its face reference came from, how it was cropped, and what was
measured about it. One **current** pack per character, derived from that
character's **accepted portrait** — never a portrait its owner has not accepted, never a gallery image, never an old
avatar — keyed by a **SHA-256 over
the stored normalized WebP bytes**, so bytes that merely *look* the same are a different source. Revisions are **rows**
in `image_identity_packs` (migration 0101, the `images/identity-pack-*` service modules): a partial unique index enforces one `current`
row per character, and each revision carries its status (`pending`/`ready`/`unusable`/`failed`/`stale`/`superseded`),
crop method (`detector`/`heuristic`/`manual`), geometry, measurements, warning codes and review actor. The **pack row,
not the crop's `images.meta`, is the authority** for which crop is current.

## The source is the ACCEPTED portrait

A character carries two portrait pointers, and only one of them is an identity. `characters.avatar_image_id` is the
**candidate**: the picture the portrait studio, the library card and the chat strip show, written by every generate,
upload, promotion and clone. `characters.accepted_avatar_image_id` is the **identity source**, written only when the
owner accepts the candidate, with `accepted_at` recording when. Acceptance is a claim about an image id, never a
boolean — the previous accepted portrait has to stay nameable while a newer candidate sits unaccepted. Both are soft
pointers (no FK), like every other image pointer an entity keeps.

Every consequence follows from that one split:

- **Acceptance is the only trigger.** Preparation is queued fire-and-forget by the accept route and nothing else;
  generating, uploading, promoting or cloning a portrait moves the candidate and derives nothing. Nothing spends work,
  or invalidates a working reference, because somebody tried a new picture.
- **An unaccepted newer candidate changes nothing.** The pack stays `current`, stays usable, and keeps naming the
  accepted bytes; the studio shows the new portrait beside a *Not accepted* badge, and identity-critical renders keep
  using the last accepted face.
- **Accepting invalidates and re-derives.** The previous current revision is marked stale before the dedupe runs, and
  a revision for the newly accepted bytes is derived, so a character never keeps a `ready` pack for a portrait it no
  longer accepts.
- **A stale acceptance can never be applied to the wrong picture.** The accept request names the image id it saw, and
  the write is guarded on that id still being the candidate; anything else is refused (`portrait_changed`) with the
  current acceptance. Accepting what is already accepted writes nothing and queues nothing.
- **No accepted portrait ⇒ no pack.** A null accepted pointer resolves as `source_missing`, exactly as no portrait at
  all always has, so an identity-critical render gets the existing clear refusal rather than an unaccepted image. A
  character with no accepted portrait still renders scenes from text, since there is no identity to preserve.
- **Clearing acceptance and deleting the accepted portrait are the same shape.** Both null `accepted_avatar_image_id`
  and `accepted_at` together and leave the pack rows alone: every pack read compares against the accepted pointer, so
  a null one already reads as no usable reference. Deleting a candidate the owner never accepted disturbs neither the
  pointer nor the pack.
- **A clone starts unaccepted.** The copy carries the copied portrait as its candidate and no acceptance: pack rows
  and hidden crops never cross an owner boundary, and whether that face is this character's identity is the new
  owner's decision.
- **The reference view set is a sibling derivation, not a pack revision.** Accepting a portrait derives two things from
  the same bytes: this pack, which is what the character's face looks like, and the reference view set
  ([pipelines/reference-views.md](pipelines/reference-views.md)), which is what the rest of the body looks like from
  the other sides. They share the accepted pointer, the source content hash and the "hidden asset, deleted with the
  character" rule, and nothing else: a view is never a pack revision, a pack revision is never a view, and neither
  invalidates the other. A view render consumes this pack as its identity reference like any other identity-critical
  lane.
- **A view may stand in for the pack's anchor only when the shot hides the face**, and only on a model with a single
  reference slot: a portrait's face locks nothing in a render taken from behind, and the substitute is derived from the
  same accepted portrait, so the pack remains the only identity source
  ([pipelines/reference-views.md](pipelines/reference-views.md) §Consumption and reference ordering).

## The crop is a hidden asset

`kind: "identity_face_crop"` is written through the normal row-before-file WebP path
and is a member of `HIDDEN_IMAGE_KINDS`, whose membership and reach are owned by
[asset-registry.md](asset-registry.md) §Hidden kinds. Two further gates are this lane's own: the portrait studio's
routes use a positive allow-list (`PORTRAIT_IMAGE_KINDS` = avatar + variant), so list/read/delete cannot address a
crop, and `promoteVariant` enforces the same list, refusing any other kind (`images.promote.not_portrait_kind`) — a
render *input* is never a portrait, and neither is chat content filed under the character.

## Derivation v1 is heuristic-only, deliberately

`IdentityFaceDetector` (`images/identity-pack-detector.ts`) is a
real seam, but the shipped adapter is `nullIdentityFaceDetector` (`"null_v1"`) and reports nothing: picking a library
is a trial-slice decision, and any candidate must run locally (the portrait never goes to a third-party face service).
Automatic derivation is therefore the deterministic `heuristic_v1` crop for portrait-shaped sources (height/width
1.2–2.2, squared, top offset 0.08 of source height), carrying the `heuristic_crop` warning and never promoted to
`detector` by inference — and it **fails closed with `no_usable_face`** on any other shape rather than guessing a
rectangle out of a group shot. Face-box expansion, lost-padding refusal and the multi-face `ambiguous_faces` refusal
(never the biggest or most central face) are implemented and proven against injected test detectors. Every tunable
number lives in `packages/image-system/src/core/identity/identity-pack-policy.ts` behind `derive_v1` (bump when crop **bytes** would change) and
`policy_v1` (bump when a **threshold** re-judges stored measurements), with golden fixtures pinning the geometry so "the
crop moved" is always deliberate. The v1 values are conservative placeholders; blur and occlusion
thresholds are `null` — defined, not armed.

## A manual crop has its own, lower floor

The editor's owner-drawn square is held to `IdentityCropPolicy.minimumManualOutputSidePx` (128px at v1), not the
automatic `minimumOutputSidePx` (256px) — a human may frame a tighter face crop than automatic derivation would ever
propose, and the whole point of the editor's zoom (`identity-crop-dialog.tsx`: a slider and +/- buttons, both
keyboard-accessible; panning once zoomed by dragging the viewport or by arrow keys when it has focus; the selection
stays in view after every nudge or drag; all on top of the existing drag/resize square, still in source pixels) is to
make that framing accurate on a source where the face is a small fraction of the frame. A manual square between the
two floors is **enlarged** to the
automatic floor on encode (`identityManualCropOutputSide`, a Lanczos resize that allows upscaling — the one path in the
service permitted to, since every other crop path refuses rather than inventing detail) rather than refused or stored
at its raw size; the editor discloses this beside the stored-reference preview before save. Below the manual floor a
crop is still refused (`crop_too_small`), with the actual minimum named in the refusal. None of this moves
`derive_v1`: the automatic floor, its heuristic geometry and its golden fixtures are unchanged, and a manual crop keeps
being evaluated against the same intrinsic thresholds (blur, occlusion, padding) every method uses — only the
crop-size floor is substituted for the one call.

## A stored verdict is not eternal truth

Rows persist *measurements*, never `quality.accepted`, so a revision stamped
with an older `policyVersion` is **re-judged on read** by `projectIdentityPackPolicy` (`images/identity-pack-store.ts`) —
one helper shared by all three read seams (`ensureIdentityPack`'s reuse path, `getIdentityPackForOwner`,
`evaluateIdentityPackForProfile`), so a policy bump can never leave one of them quoting a verdict the others dropped.
It is a **projection, not a repair**: the row keeps the status and warnings it was finalized with (a revision is a
historical claim, and admin history shows it), while readers get today's answer — blockers make the pack `unusable`
with a non-retryable code, warnings are recomputed from the stored numbers, and the two *provenance* warnings
(`heuristic_crop`, `manual_admin_override` — how the crop was authored, not what a threshold measured) survive
unchanged. Only `ready` revisions are projected: a loosened policy cannot promote a refused revision, which has no crop
bytes to hand anybody, so that direction is a re-derivation.

## `ensureIdentityPack` is the one entry point

It is idempotent: authorize → hash the source → reuse a matching
ready/unusable revision → coalesce behind a **keyed single flight** (`identity_pack:<characterId>`, also the advisory
lock inside both transactions) → else reserve a `pending` revision, derive **outside** the transaction, and finalize by
**compare-and-set** on the same source pointer and hash; a derivation that loses that race goes stale and its crop is
deleted at once. The keyed lock only covers one process, so **another machine's live reservation is joined, not
raced**: the reserve transaction — the one current-row read taken under the advisory lock — leaves a `pending` row
standing when it matches this source and is younger than the 15-minute staleness bound, and the caller polls the row
(no database transaction held — the in-process character key is, which is why the join gets its own 5s budget — 250ms
granularity) until it settles, then answers through the same projection any other reader uses. Waiting purposes
(`identity_render`, `admin_trial`) join; `background` declines promptly with `pending_conflict` rather than starting
duplicate work; a manual crop save gets the editor's `busy` conflict. One re-entry at most — a second consecutive
in-flight degrades to a retryable `derivation_failed` — with one exception: a FORCED re-derivation (reset-to-automatic,
admin regenerate) whose join timed out re-enters with leave to reclaim the wedged reservation, the operator's escape
hatch the staleness bound is otherwise 15 minutes away from providing — leave bound to the joined row **by id**, so a
replacement reservation standing in its place is joined or refused, never clobbered. Retiring a live
reservation instead is a legal write the one-current index cannot catch, and costs two detector runs, two crops, and a
deleted crop for the loser. Retry backoff is **derived from the revision rows** (their count is the attempt number, the newest
row's timestamp the clock — 60s doubling to an hour, five attempts per set of source bytes), so no second scheduler
exists, and expected failure is a value — `blocked` with an actionable code — not an exception. Preparation is queued
fire-and-forget by **portrait acceptance** as an `identity_pack` job (local lane, one
live per character); a pack failure never fails the acceptance. The job is one of the owner's job slots
(`claimOwnerJobSlot`, [../streaming-api.md](../streaming-api.md) §Rate limits & cost controls): the one-live dedupe and
the cap's count are read under the same per-owner lock in one transaction that locks no character row, so two
acceptances of one character admit at most one job and acceptances across characters never pass the cap. At a full
cap nothing is written and the refusal is logged (`images.identity_pack.job_cap_refused`); the previous pack is already
stale, and the next acceptance or the first identity render's lazy ensure prepares the character. **That live job
converges, which is what makes the dedupe safe**: once its `ensure` settles it re-reads the character's canonical
pointer and derives again when the current revision doesn't cover it — otherwise accepting portrait B mid-derivation
left B prepared by nobody (B's trigger
correctly invalidated A's pack and was correctly suppressed by A's job; A's derivation then correctly lost its finalize).
A pass is only repeated because the accepted pointer MOVED (a recheck naming the source that pass just targeted means
the same call with the same arguments, so it stops and leaves the retry to the backoff clock); bounded at 3 passes, each
re-reading the LATEST accepted pointer so a burst of acceptances collapses onto the final one; another process's live
reservation for that pointer stops the loop rather than being polled from a job slot; a throw doesn't recheck (it means
the database is failing, and every recheck read is another one of those). Past the bound it stops with `source_changed`
and leaves the character to the next trigger or a lazy ensure. The job payload records the source each pass targeted,
the last outcome, and why it stopped — a detached job has no diagnostic sink, so the row is it.

## Lifecycle

A changed source makes the pack stale (read-time hash verification is the backstop), and a deleted one
invalidates the pack through a **maintenance registration hook** (`registerIdentityPackMaintenance` — a registry rather
than an import from asset deletion back into the pack service, which would close a cycle;
[asset-registry.md](asset-registry.md#ownership) owns its installation boundary). **Ordering is load-bearing:
`purgeImagesWhere` fires that hook BEFORE the rows go**, because `source_image_id` is a `set null` FK and a pack is
findable by source id only while that id exists — invalidate afterwards and the character keeps a `current`, `ready`
revision over bytes that are gone. Every purge-based delete inherits it; the portrait studio's own `DELETE` repeats it
around its hand-written delete, and `clearEntityImagePointers` still runs the hook for ids whose row survived a kind
guard. Three defences, not one: that ordering, the FK, and `projectIdentityPackPolicy` refusing any `ready`/`pending`
revision whose source id is null (`source_missing`, and the owner summary calls it stale) so no reader can surface one
however it arose. The same hook gives the 6-hourly `image_sweep` ([asset-registry.md](asset-registry.md)) its identity pass: bounded idempotent cleanup of
retired revisions' crops after a **7-day diagnostic window** (pack metadata survives as the audit trail, the current
revision is never touched, `pending` rows abandoned by a dead process are retired at the 15-minute job-staleness bound,
a `current` row that lost its source is retired so its crop can age out at all, and orphan crops go too), plus
consistency **findings** counted into the sweep job's payload rather than silently repaired. Hidden crops are
hard-deleted with the character, one case of the character delete route's general rule — an image
survives its character iff its kind is Gallery-listable (`GALLERY_IMAGE_KINDS`: scene,
portrait_variant, entity) — carried out by `deleteNonGalleryCharacterImages`
([asset-registry.md](asset-registry.md) §Deletes), never `deleteEntityImages`. The narrower,
identity-pack-scoped `deleteCharacterIdentityAssets` (guarded by kind *and* entity) still exists for
callers that want exactly "this character's hidden identity assets, and nothing else" — the route
itself does not call it. Copy and publish stay
isolated: a clone carries no crop and no acceptance, and the destination derives its own pack once its new owner
accepts the copied portrait.

## Surfaces

Owner lane `/api/characters/:id/identity-pack` — `GET` (summary; a pure read that never derives, so
`none` and `pending` are answers rather than spinners), `POST ensure`, `POST manual-crop` (409 with a fresh summary on
a stale editor save, 422 on a measured rejection), `POST reset-automatic` (a new automatic revision, not an undo) —
plus the acceptance pair `POST`/`DELETE /api/characters/:id/portrait/accept`, all
authorized from the **character in the URL**, with a body `packId`/`revision`/`sourceContentHash` only as a concurrency
guard. Every route answers `{ summary }`; the two write routes add an optional `blocked: { code, retryable }` when the
refusal happened **before** a revision existed (no portrait, source still generating, unreadable bytes, single-flight
timeout) — that outcome is invisible in the re-read summary, so without it a Prepare click answers with silence. The
portrait studio shows a quiet `IdentityReferencePanel` (keyed on the character **and** its accepted portrait, so an
acceptance re-reads instead of showing the previous pack's state; an unaccepted candidate changes no pack field and
deliberately does not re-read; renders nothing if the read fails) opening
`identity-crop-dialog.tsx`: a drag/resize square over the canonical source — zoomable and, once zoomed, pannable, so a
small face on a full-figure portrait can still be framed precisely — live preview, plain-language warnings (including
when the framed square will be enlarged on save; see "A manual crop has its own, lower floor" above), and the
`blocked` code in the owner's words when a prepare or reset refuses. The
**self-scoped** admin lane `/api/admin/self/identity-packs` adds a bounded preparation `batch` (dry run, hard caps,
named trial-corpus registry, empty), per-pack `history`, and a recorded `override` waiving a *reviewed
threshold* only (ownership, bounds and stale-hash refusals stand whoever asks; the revision records actor, reason and
the `manual_admin_override` warning). No route returns image bytes or URLs, admin included.

## Render-lane consumption is unconditional

**The pack is the only identity source.** `images/identity-pack-references.ts`
(`evaluateIdentityPackForProfile`) maps the current pack plus the profile's declared strategy
(`referencePolicy.identityStrategy`: `canonical_only` — every profile's default ·
`face_detail_only` · `canonical_then_face_detail` · `face_detail_then_canonical`) to ordered role candidates
(`canonical_identity`, `face_detail`) carrying ids, measurements and provenance — never bytes, never a model choice —
and refuses **before** provider reservation. `images/identity-pack-consume.ts` (`identityPackRenderReferences`) is
the lane entry: owner-scoped ready-only byte reads for each allowed candidate, generic `identity`-role references for
the planner, and the provenance list the lane persists on the output row's `meta.identityReferences`. The three
identity-critical lanes consume it — portrait variants, chat looks, and the chat scene cast's look-less-member anchor
(a minted chat look stays the anchor: it carries current wardrobe/state and is itself downstream of the avatar) — and
a blocked pack refuses the render, with the actionable correction in the refusal, rather than substituting a Gallery
image or reading the avatar row directly. A character whose pack cannot be prepared (no accepted portrait, an
ambiguous source, an undersized crop) gets its identity-critical renders refused until the portrait is accepted or the
crop is fixed; a character with no accepted portrait still renders scenes from text, since there is no identity to
preserve.

The flagged owner-admin face-repair action
([../image-generator/face-repair.md](../image-generator/face-repair.md)) is a fourth consumer,
reached through the same `identityPackRenderReferences` entry point with the same refusal
vocabulary — it pairs its resolved profile with `canonical_then_face_detail` in memory rather than
adding a fifth stored `referencePolicy.identityStrategy` value.

## The fixed-trial harness

Admin-only infrastructure for the reference trial: four tables (migrations
0102/0103 — `image_identity_pack_trial_runs`/`_cells`/`_grades`/`_verdicts`; one verdict row per
profile/strategy slot, upserted so a concurrent ruling can never clobber another), a service
(the `images/identity-pack-trial-*` modules: store, plan, execute, render, review), owner-admin routes under `/api/admin/self/identity-packs/trial`, and a Settings →
Identity trials page. A run expands characters × profiles × strategies × six checked-in prompt fixtures (two per
identity-critical task) into at most 96 cells, resolves each through `ensureIdentityPack` (purpose `admin_trial`) +
`evaluateIdentityPackForProfile`, and **refuses — never trims** — blocked packs, over-capacity reference sets, and
detector-method cells (no detector exists in v1). Execution is bounded (1–20 renders per click, single-flight per run;
the daily budget + storage backpressure are charged inside the run lock for exactly the cells the pass picked, through
a route-supplied guard, so a refused or empty pass is never billed); each cell re-verifies its pinned fixture, model
version, pack revision, and compiled prompt and control fingerprints before rendering. The trial dispatches
the checked payload on the [pinned image-system binding](providers/render-intents.md#the-workspace-split),
with its ordered pack references and bounded prediction deadline. A stale fingerprint refuses before submission.
**Execute** also reconciles a stale Civitai cell before starting any replacement for that cell.
A recorded workflow is read and its original output is imported without using the render budget.
If a provider read is temporarily unavailable, the cell remains eligible for reconciliation.
If acceptance cannot be verified, the cell fails with that explanation rather than paying again.
An untouched queued cell can still run normally.
A returned image with a conflicting provider version or transport-trimmed inputs stays available for audit
and its cell is ineligible for comparison. Outputs land as the hidden kind `identity_trial_output` — in `HIDDEN_IMAGE_KINDS` beside the face crop, owner-viewable for review, deleted with the run
and swept with the character. Review is blinded pairwise (left/right from sha256 parity of run + pair id, persisted on
the grade row; grades stored unblinded), aggregated per profile/strategy pair, and closed by a recorded verdict with
actor, reason and policy version. The harness measures packs through the same evaluation the lanes consume, and runs
independently of any render. The `images/identity-pack-trial-*` modules named above are the
implementation record; this page states only what the harness guarantees.

## A new warning or failure code requires copy

The server reasons about stable codes only;
`components/characters/identity-pack-copy.ts` is the single exhaustive code → English map, so adding a code without
copy is a **compile error**, not a raw identifier on someone's screen.
