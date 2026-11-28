# Reference views

A character's **reference view set** is the accepted portrait re-rendered from the other sides:
four angles in two wardrobe states, built once, reviewed by the owner, and reused by every later
render that needs a body rather than a face. It is a sibling derivation of the accepted portrait,
beside the identity pack — [identity-packs.md](../identity-packs.md) owns the face crop; this page
owns the views.

## Owns / does not own

Owns the view vocabulary, the build lane, the review lifecycle, and the storage the set lives in.
Does not own: the shared render shell and asset rules ([../asset-registry.md](../asset-registry.md)),
the identity references every view render sends ([../identity-packs.md](../identity-packs.md)), the
full-body images every view is built with ([body-reference-images.md](body-reference-images.md)),
the compiled prompt program ([../character-prompts.md](../character-prompts.md)), or portrait
acceptance itself, which makes the explicit build action available.

## What a view depicts

- A view is the pair `{ angle, wardrobe }`, and the set is the **cross product** of the two
  registries in `contracts/images/reference-views.ts`. Every count in the app — the cost text, the
  studio grid, the quota charge — reads the registry's length; no surface spells a number.
- The four angles are `front_full`, `back_full`, `side_left`, `side_right`. Each carries its own
  `SceneCameraSpec` and a camera id the digest selection fingerprints. All four are `full_figure` at
  `eye_level`: below-waist morphology is exactly what a later render must stop inventing, and a
  waist-up frame would cut it. Every angle clause ends with the **same shared full-length clause**,
  which names the body's two ends as places — the top of the head, the floor underfoot — because the
  camera's framing line alone leaves an edit model free to return the portrait crop it started from.
- **Side handedness is subject-relative.** `side_left` turns the character's own left side toward
  the camera. The camera vocabulary has no left or right — `profile` says side-on and stops — so the
  instruction fixes it, and it fixes it against the body, because a mark on the character's left
  shoulder is on the character's left in both the sheet and the scene that anchors to it.
- **A side instruction states that handedness twice**: subject-relative first, then the
  camera-relative consequence it forces — a subject whose own left side is toward the lens faces the
  frame's left edge, with the own right side turned away from the camera, and `side_right` is that
  geometry mirrored. A model resolves a frame direction more reliably than a possessive one, and
  stating both means either half alone still lands the same picture. The two side entries are
  therefore exact left/right mirrors of each other, each naming its own side before the frame's.
- **`back_full` states the head's geometry positively, never as a turn** (#669): the character
  faces away from the camera with the head facing the same direction as the body, only the back of
  the head and hair toward the lens, the face fully hidden. The earlier wording asked for the head
  "turned away from the lens" — a turn is still a turn whichever word points at it, and a model
  asked for one routinely resolved it as a glance back over the shoulder, undoing the back view it
  was meant to produce. The replacement states the resting geometry the shot already has instead of
  naming a motion away from something, which is what rule 3 below actually requires.
- The two wardrobe states are `clothed` (the saved default outfit at full length) and `bare` (undressed).
  `bare` carries `intimate: true`, and that flag is the single gate for three things: the age
  refusal, the intimate reveal, and eligibility to be sent to a lane running without intimate
  allowance.
- Instruction phrasing obeys the three rules the camera registry holds itself to — **no limb nouns,
  no gendered pronouns, positive phrasing only** ([../../contracts/README.md](../../contracts/README.md)
  for where registries live; `scene-camera.ts` states each rule's scar). Every phrase is a `{name}`
  template, bound at assembly.
- A view is shot against a **plain, even studio backdrop**. A view anchors a body, not a place: a
  view rendered in the portrait's kitchen would carry that kitchen into every scene it anchors.

## How a view is rendered

The portrait-variant lane's machinery pointed at a fixed camera
([portrait-variants.md](portrait-variants.md) is the reference implementation). Four differences:

- The cut comes from `buildStandaloneSubjectCut` **directly**, under the angle's own camera and
  camera id — not `buildStandaloneLaneCut`, whose intimate consent gate is welded shut for every
  standalone lane.
- `clothed` materializes the saved default outfit through the shared garment owner at the fixed
  `full_figure` framing. In this lane, its visible garment identities, authored descriptions and visual appearance
  notes therefore reach the compiled request, including a lower-body piece an accepted bust portrait
  cannot show. The portrait remains the identity anchor and supplies only the clothing style it visibly
  establishes; the saved outfit is authoritative for unseen clothing. `bare` passes **no garments**,
  so the coverage readout reads fully bare and the adapter's exposure facts state it;
  no prompt text asserts nudity — except the `civitai/qwen-image-2.1` dialect
  (`qwen_21_instruction_edit`), which states it explicitly since this endpoint pairs no anatomy
  LoRA for `bare` (owner ruling 2026-10-01; see [../prompt-programs.md](../prompt-programs.md)
  §Families). It does so only on the `bare` view's own route, which passes the intimate reveal
  behind the age gate; a `clothed` view whose saved outfit leaves the body bare states the
  exposure facts alone.
- A `bare` view takes the **intimate route**
  ([../providers/loras.md](../providers/loras.md) §The intimate route), resolved the way the
  `nsfw_test` variant kind resolves it, because the scenes that consume these views take the same
  route. On a model the route's policy lists — Civitai Qwen Image 2.1 — the view renders on the
  resolved `variant` profile itself, carrying that model's curated anatomy LoRA only when one
  resolves. On every other model it runs on the anatomy LoRA paired with
  `qwen/qwen-image-edit-2511`, and a pairing that cannot be assembled fails that view alone, with
  the missing leg's own words; the clothed views are unaffected.
- The instruction is the angle clause, the wardrobe clause and the backdrop clause, name-bound. A
  clothed view is a `subject.wardrobe` edit, so the compiler never asks it to preserve the saved
  garment facts unchanged from the portrait source while it supplies those facts as the requested
  outfit. The compiler supplies the identity lock (adapted to the angle's face visibility), the age anchor and
  the exposure facts; none of them is hand-written. On `civitai/qwen-image-2.1`, `back_full`'s
  `hidden` face visibility drops "face" from the identity lock — asking the identity images for
  skin tone and apparent age only, and stating positively that the face stays hidden for this shot
  — and states a 2.1-owned positive sentence about the back of the head and hair rather than the
  shared dialect family's "do not rotate" wording (#669, following up #428's fix on the shared
  families). The same adaptation fires on any ordinary chat scene shot from behind on this model,
  not only a reference view: the rule lives in the dialect, keyed on face visibility, not on which
  caller asked for the render. See
  [../character-prompts.md](../character-prompts.md) §Identity on a reference-anchored render.

References are the character's identity pack (`identityPackRenderReferences`), so an ineligible pack
refuses the view rather than substituting another image, followed by the view's approved upstream
view when it has one (§Build order), then the character's body images the view's wardrobe takes, as
optional `body` references ([body-reference-images.md](body-reference-images.md) §Routing). The
renderer receives exactly the send list the prompt program was compiled against, through the
[shared execution path](../providers/render-intents.md). Each attempt stores its image-system
report under `meta.runReport` on the reserved image row. The sheet exposes the slot's status,
review state, and recovery eligibility. The output is a
`reference_view` asset carrying the view, the generation version, the model, the LoRA when one was
sent, a `bare` view's intimate-route record (`meta.intimateRoute`), the upstream view it was
rendered from when one was sent (`meta.referenceView.upstream`), the body images it sent
(`meta.referenceView.bodyReferences`), the identity provenance, the visual digest and the program's
own meta.


The undressed **right** view may also use the approved, current undressed **left**
profile as a secondary body reference. The dressed right view still sets camera, pose
and framing; the left view contributes proportions and silhouette only. The prompt
asks for a new opposite-side view of the same person, with one-sided features kept on
their original anatomical sides. Required identity images and the references the
original plan sends have priority. If the left view is unavailable or cannot fit,
the renderer uses the existing right-side plan. A sent left view is identified by
its image, attempt and lineage in `meta.referenceView.secondaryBodyView`. It is not a
dependency, so replacing or approving it neither invalidates nor rebuilds the right view.

For an optional front-to-left comparison, hold the model, approved clothed-left
reference, prompt, framing and identity inputs fixed. Compare the existing left
plan against one with the approved undressed front added for shape only. Score
both for profile orientation and body consistency; the normal left route uses
no front reference. This comparison is not run by an ordinary build.

## Build order

The views share one body because they are built in order, from approved views, rather than as
independent guesses. The order is a pure function of the registries (`referenceViewUpstream`,
`contracts/images/reference-views.ts`), and the studio's controls and the server's queue both read
it.

- **The root is `front_full` / `clothed`.** It uses the identity pack and any eligible body images.
- **Every other angle's `clothed` view builds from the root**, and **every `bare` view builds from
  its own angle's `clothed` view** — a wardrobe names the same-angle wardrobe it builds from
  (`buildsFrom`), so the body an undressed view shows is the body that angle already shows dressed.
- **A view builds only once its upstream view is approved.** On a fresh character the build action
  starts the root alone; every other slot carries `waitingOn` (its upstream slot) and the studio
  shows a waiting state in place of its build and regenerate controls. A regeneration that names a
  waiting slot is refused whole with a 409 `waiting`, before anything is charged — and so is one
  that names a view together with a view built from it, directly or through another
  (`referenceViewsWaitingInBatch`): the request replaces the upstream that view would render from,
  so the dependent waits for the new upstream's approval instead of being charged twice.
- **The upstream view rides the render as an optional identity reference** of the same person,
  after the identity pack's required anchors, so a model with too little capacity drops it like any
  optional reference (`dropped_for_capacity`) rather than refusing the plan. It is read through
  `loadConsumableReferenceView`, carries its own asset's appearance revision to the prompt seam as
  any view does ([../character-prompts.md](../character-prompts.md) §Identity on a
  reference-anchored render), and is introduced by the registry's clause for the relation
  (`referenceViewUpstreamBinding`): another angle is "seen from the front in the same clothing, the
  same person with the same body"; a `bare` view's upstream is "seen from this same angle while
  dressed, the same person with the same body to show undressed". Each dialect weaves the clause
  into its own sentence for the slot ([../prompt-programs.md](../prompt-programs.md) §Reference
  slots); no lane writes prompt text of its own.
- **A row records the upstream attempt it was rendered from** (`upstream_view_id`), by that
  attempt's **lineage** (`referenceViewLineageId`): its own id, or for a restored copy the attempt
  it copies (`origin_attempt_id`). Every comparison against an upstream compares lineages. The worker
  reads the upstream before reserving, and the reservation confirms under the character lock that
  it is still that slot's approved current attempt; otherwise the slot reserves nothing, renders
  nothing and keeps what it shows, and both the read and the reservation say so
  (`upstream_unapproved`). A render whose model had no room for the
  upstream records none. The root, an upload, and every row built before the build order existed
  record none, and none of them can go stale by the upstream rule.

## The age gate

`plannedReferenceViews` drops every intimate view unless the character's `identity.apparent_age`
resolves to a value the image age vocabulary carries — the adult floor, with no exception. A
profile carrying that attribute more than once passes only when every entry is an adult value,
so no source precedence can resolve a minor band behind an adult one. It is a
**gate in the plan**, never a prompt instruction: the view is simply not built, and nothing about
the character's age reaches a model. The rule is `imageAgeAllowsIntimate`
(`contracts/images/reference-views.ts`), and it is the one age gate every intimate image lane
applies: the `nsfw test` bench ([portrait-variants.md](portrait-variants.md) §The `nsfw test`
anatomy bench), an intimate chat scene ([scene-framing.md](scene-framing.md) §Staging takes the
intimate route) and the Image Lab's staged scene ([../../image-lab/staged-scene.md](../../image-lab/staged-scene.md)
§The age gate) ask it too, on every model. The explicit build route charges the budget from the same
helper the job plans from, so the charge and the work can never be two numbers.

The plan keeps a non-adult's `clothed` views, and the prompt seam stands behind them: a subject who
fails the same rule and whose coverage reads the chest or groin bare refuses to compile
(`image_prompt_program.non_adult_exposed`, [../character-prompts.md](../character-prompts.md)
§Refusals the seam adds). A non-adult with no saved outfit reads bare on the clothed axis too, so
that view's row fails before spend with the seam's reason, which asks for a saved outfit; a dressed
non-adult's clothed views build as before.

Eligibility is live character truth rather than a creation-time decision. If apparent age later
becomes minor or unresolved, every `bare` slot projects `ineligible` immediately, including an
older approved attempt. The studio keeps its image and review provenance visible but disables
review, restoration, regeneration, and upload for that slot. Reservation, finalization, review,
restoration, and upload installation all re-read the current plan while holding the character row
lock; a render that crossed the gate after reservation settles stale. Consumption holds that same
lock across the plan projection and asset read, so an age edit cannot commit between eligibility
approval and opening the bytes.

## Cost and slot leases

- Accepting a portrait writes the identity pointer only. It starts no reference-view job and spends
  no image budget. Re-accepting the current portrait remains a no-op.
- **Build N reference views** is a separate disclosed action. It claims every planned slot that is
  `missing`, `failed` or `stale`, not waiting on its upstream, and not `recoverable`
  (`referenceViewsReadyToBuild`), and charges the daily image budget for exactly the slots the
  request newly claims. Reference views are a hidden kind, so the storage leg is skipped;
  backpressure and the daily provider budget still apply.
- **Approval is a spending action.** Approving a view, or uploading one, queues the views built
  from it that are then `missing`, `failed` or `stale` — never `rejected`, and never a
  `recoverable` failed view (§Recovering a paid output) — as one build, admitted
  and charged by the same helper the build action uses. The Approve control and the upload dialog
  state the count beforehand from each slot's `approvalBuilds` / `uploadBuilds`, computed by the
  same projection with that approval assumed (`referenceViewBuildsOnApproval`), so the disclosed
  count and the charged count come from one rule. A refusal leaves the approval standing, queues
  nothing and is reported per target (`budget_refused`); the build action then offers those views.
  A rejection or an undo queues nothing.
- **Each slot has one heartbeat-backed lease.** A request may claim every requested slot that has no
  live lease while another job continues on disjoint slots. An overlapping slot converges on the
  current attempt and reports `busy`; partial admission reports one result per requested target.
  A recovery holds the same lease while it runs (§Recovering a paid output).
- **One line of the build order builds at a time.** The claim, under the character lock, also
  reports `busy` — unleased and uncharged — for a slot whose upstream or whose dependent, at any
  depth, holds a live lease or a pending attempt, or was claimed earlier in the same request
  (`referenceViewLineBusy`). Two requests that each passed the routes' own checks therefore never
  both lease an upstream and a view built from it; siblings are not on one line, so an approval's
  dependents and a build of the root alone claim as before.
- **A view is not replaced while views built from it are rendering.** Regenerating, uploading or
  restoring a slot is refused as `busy` while any slot built from it — directly or through another
  — holds a live lease or a pending attempt (`referenceViewDescendantBusy`; each slot's
  `downstreamBuilding`): replacing the upstream mid-render would let those renders land stale,
  already charged and offered by the build action again.
- **A batch is one job, one admission and one charge over its newly claimed targets.** The character,
  the accepted portrait's bytes and the wardrobe are read once; from there every admitted target's
  provider request begins without waiting for another target in the same batch to settle. There is
  no render-count limit inside the job. What a sheet may cost is the daily image budget's question,
  and how many batches may run at all is the per-user job cap's.
- A job records its leased slots in its bounded payload. Reservation binds the new pending attempt
  id to that lease in the same short transaction that replaces the prior current row. Provider work
  runs after the transaction commits, and settlement releases that slot while the job's other slots
  may remain live.
- Lease liveness follows `heartbeat_at`, not job creation time. An expired job is failed, its
  abandoned pending attempts become failures, and a later request may claim those slots. Every
  sheet read, and the scheduled sweep's reference-view pass, reconciles them under the character
  lock (`reconcileExpiredReferenceViewWork`) by what the attempt's render row says. That row names
  its attempt (`meta.referenceView.attemptId`, written when the build reserves it), so the pending
  attempt itself carries no link. A render row still `pending` with no live render lease is failed
  there and then, through the image sweep's guarded reclaim shape, keeping `meta.render`
  ([../asset-registry.md](../asset-registry.md) §The sweep). Then:
  - a render row that still holds a live render lease is running, so its attempt stays `pending`
    and the next read judges it again;
  - a render row that offers a paid output — it recorded both ids before downloading, or failed
    undelivered before its build could fail the view — fails the attempt linked to that row, with
    the upstream lineage the row records as sent, exactly as an ordinary undelivered failure; the
    slot projects `recoverable` (§Recovering a paid output). Its stored message names
    `civitai_output_undelivered` like an ordinary undelivered failure's, which is what the studio
    reads to say the offer has lapsed once it is withdrawn or stale. A row the image sweep
    reclaimed first offers its output the same way;
  - anything else fails the attempt with no link, retryable.
- A late worker must still own the live lease and the current pending attempt to finalize or fail
  it; otherwise its write is fenced out.
- **Duplicate slots converge to one attempt.** A request naming the same slot twice is normalized
  (`normalizeReferenceViewTargets`) before admission, so it is charged once and rendered once: two
  simultaneous attempts on one slot would supersede each other mid-render, and the second render's
  only product would be a charge.
- A view render that fails — a moderated `bare` view is the expected instance — fails its own row
  with a classified failure code and the provider's words, and the other views carry on. The row
  keeps its failed render's own `images` row as its `image_id`, with the upstream lineage that
  render actually sent, because a render can be billed and still fail its download
  (§Recovering a paid output). The sheet reports a failed row's `imageId` as null, whatever it
  projects, and nothing draws, consumes, restores or lists it. A `pending` attempt has no link
  until its render settles; lease reconciliation links an abandoned one only to a render row that
  offers a paid output.

## Lifecycle

- **Staleness is read-time comparison, never a background write.** A view is stale when it is not
  the slot's current row, when its source is not the portrait the character has accepted right now,
  when its asset is missing or unreadable, when its generation version is behind, when the
  upstream attempt it was rendered from is no longer that slot's approved current attempt, or —
  for a rendered view — when the body images routed to its wardrobe are no longer the set it was
  rendered against ([body-reference-images.md](body-reference-images.md) §Out of date). Because
  nothing is rewritten when the accepted portrait moves, re-accepting the earlier portrait revives
  exactly the views that were rendered from it.
- **The sheet is projected in build order** (`projectReferenceViewSlots`), so staleness flows down
  it: regenerating the root makes the views built from it stale, and the `bare` views built from
  those stale with them. Undoing an approval does the same, and approving that same attempt again
  revives the views built from it without rebuilding them. So does approving a restored copy of
  that attempt: the copy carries the original's lineage, so neither the views built from the
  original nor the Approve control's count asks for them to be rebuilt.
- **A current view whose file is gone stops reading approved.** The projection reads the asset
  row's status, so a vanished file is settled the way the image sweep settles any ready row that
  lost its file — `failImage`, stamping the failure time — by every ordinary sheet read
  (`reconcileLostReferenceViewFiles`, beside lease reconciliation) and by a consuming read that
  finds the bytes missing. Only a missing file settles an asset; a transient read error does not.
  The view then reads stale, so the build action offers it and the views built from it wait,
  rather than each build of them being charged for an upstream that cannot be sent.
- **Attempts are rows.** A new attempt marks the previous current row `superseded` and inserts its
  own, in one transaction; a partial unique index holds *one current row per (character, angle,
  wardrobe)* at the storage layer.
- Rows are never deleted. A retired row's **asset** is purged by the scheduled sweep seven days
  after it was retired — the same window the identity pack's retired crops use, and never for a
  `current` row, whatever its status. The whole set is deleted with the character.
- **A row keeps its `verdict` through supersession.** Retiring a row overwrites its `status` with
  `superseded`, so the status of every attempt but the newest says nothing about what the owner
  decided; the stored verdict is the one review fact that outlives the retirement, and a slot's
  history is read from it.

## Review

- A rendered view arrives `unreviewed` and **is used by nothing** until the owner approves it: a
  rendered back nobody looked at is a guess, and a guess anchoring every later scene is worse than
  no anchor.
- The full-size viewer compares the current reference with the accepted portrait, side by side on
  desktop and through an image toggle on phone. Previous/Next and arrow keys move between slots;
  Approve, Reject and Undo stay in the viewer. Status and slot labels stay visible. Polling does not
  replace the displayed attempt; changed attempts offer Refresh before another verdict.
- Approve and Reject require the displayed attempt id and integer review revision. The server
  serializes reference writes on the character row and checks the current attempt, revision,
  accepted source bytes, generation version, upstream attempt, body-image set and readable asset. A
  replaced image or newer verdict returns a recoverable conflict, and a view whose upstream was
  replaced, or a rendered view whose body images changed, is `incompatible`. Undo clears the last
  verdict and review stamp only at that same revision; it
  makes the current attempt unreviewed again. Undoing an **approval** is refused as `busy` while a
  view built from it — at any depth — holds a live lease or a pending attempt, since taking the
  approval back would land those paid renders stale; the viewer disables Undo with that reason.
  Approving, rejecting and undoing a rejection never wait on it: none of them changes a body a
  dependent was built from.
- Rejection optionally records Wrong outfit, Wrong angle, Identity mismatch, Image defect and a
  correction note of at most 1,000 characters. Feedback is stored on that attempt and shown in the
  viewer, current card and history. An unfinished note lives at the reference-panel session boundary,
  keyed to the exact attempt, so Escape, backdrop close, navigation to another view, and a failed
  request keep it for reopening. Keep for later closes the form without deleting it; Discard feedback
  removes it explicitly. A successful rejection clears only the submitted attempt's draft. The note
  is review provenance; it does not change generation instructions.
- An **owner upload** is the second way a slot is ever filled, and it produces the same row with
  `method: uploaded`, already reviewed: an owner who supplies a view has performed the review by
  supplying it. The upload itself runs no model and charges no render budget; like an approval, it
  then queues the views built from it (§Cost and slot leases). Before submission, the shared crop
  dialog previews the exact 3:4 output, including pan, zoom and fitted backdrop; confirmation sends
  the normalized 768×1024 JPEG. The server re-fits it under the avatar upload's decode guards as
  defense in depth. An upload is unavailable while that slot has
  a live lease or pending attempt, or while a view built from it does; work on any other slot does
  not block it. After processing the bytes,
  installation rechecks generation activity, the
  accepted source and the current attempt/revision under the character lock before replacing the
  slot. A busy or changed result preserves the existing attempt and asks the owner to retry; only
  the refused upload's unclaimed asset is removed. A build admitted after installation can replace
  the upload through the ordinary attempt lifecycle.
- **Verdict and feedback survive supersession.** A review writes `approved` or `rejected`; an
  upload writes `approved`. Explicit Undo clears the current verdict while retaining feedback for
  correction and retry. A later attempt never overwrites an earlier attempt's review provenance.
- History offers **Use this version** for a retained compatible attempt. Restoration checks
  ownership, slot, current attempt and revision, accepted portrait id and content hash, generation
  version, that the upstream attempt it was rendered from is still that slot's approved current
  one, that a rendered attempt's body-image set is still the one routed to its wardrobe, available bytes,
  retention expiry and the pending/live generation state of that slot and of every slot built from
  it. It copies the bytes into an
  independent asset and creates a new unreviewed current candidate recording the same upstream and
  body-image set, and the original's lineage (`origin_attempt_id`, the original's own origin when
  it was itself restored). The original attempt
  keeps its verdict and feedback; its cleanup cannot delete the restored candidate's file. A failed
  restoration compensates only its own unused copy. A build admitted after restoration can replace
  the candidate through the ordinary attempt lifecycle.
- History explains unavailable, expired, incompatible and busy versions and offers Refresh. Its
  retention bound is stated alongside the list; attempts without retained ready assets are absent.
- **What a past attempt reads as is one pure function**, `referenceViewHistoryVerdict`: the stored
  verdict where there is one, otherwise a `rejected` status or a `ready` row's review stamp, and
  `unreviewed` for an attempt nobody ruled on. Rows retired before the column existed have no
  recoverable verdict and read as `unreviewed`.
- **Consumable** is one function, `isConsumableReferenceView`, and nothing else recomputes it: the
  slot's current row, `ready` under the current generation version, rendered from the portrait
  accepted right now and from its upstream's approved current attempt when it records one, rendered
  (unless uploaded) against the character's current body-image set, with a `ready` asset, reviewed,
  and still present in the character's current age-gated plan.

## Recovering a paid output

A Civitai render can succeed and be billed while its output download fails, or while its process
dies mid-download. The render's `images` row records the workflow (`meta.render.predictionId`),
the output (`meta.render.undeliveredOutputId`) and the model (`meta.render.modelSlug`) before the
download starts, and keeps them on an undelivered failure
([../asset-registry.md](../asset-registry.md) §The sweep). The failed view row keeps that row
linked — `failReferenceView` on an ordinary failure, lease reconciliation for a build that died
(§Cost and slot leases). Recovery fetches that output again and installs it as the same attempt,
with no new render. The offer, its withdrawal and the fetch, decode and shape step are the shared
paid-output rules (`paid-output.ts`); this page owns how a view applies them.

- **Recoverable** is one function, `isRecoverableReferenceView`, computed inside the projection
  from one fact the store reads off the linked row (`outputRecoverable`): that row is `failed`,
  records both ids, ran on a Civitai model (`imageModelProvider`), and carries no
  `recoveryUnavailableAt`. The slot must also be in the plan, its current row `failed`, and the
  render still current by the staleness comparison — the accepted portrait, the generation
  version, the upstream slot's approved lineage when the row records one, and the body-image set.
  An approval or upload what-if therefore answers it against the assumed upstream. A recoverable
  slot still reads `failed`: nothing about it is drawn or consumed until the recovery lands.
- **A paid render is never bought twice in bulk.** Build, its disclosed count, and the builds an
  approval or an upload queues all skip a recoverable slot (`referenceViewsReadyToBuild`). The
  slot's own Regenerate, single or batch, still renders it again when the owner asks by name.
- **Recovery is restoration's shape** (`recoverReferenceView`). Outside any lock it checks, in
  order: the owned character has an accepted portrait, the slot is in the plan, the current row is
  the named attempt and still `failed`, nothing builds on the slot or below it, the failed render
  is still linked (`expired` once retention has nulled the link), the output is still on offer and
  the slot projects `recoverable`, and the accepted portrait's bytes hash to the attempt's
  `source_content_hash`. It then downloads read-only from the stored workflow and output, outside
  any lock, and never submits a workflow.
- **It holds the slot for its whole run.** Under the character lock, after the attempt and busy
  checks again, a recovery takes the slot the way a build does: a heartbeat-live
  `reference_views` job whose lease names the slot and the failed attempt. Every lease reader sees
  it, in any tab or process — single and batch regenerate, upload, restoration and another
  recovery of the slot answer `busy`, the views on its line wait as for any lease, and the sheet
  reads `building`. The request beats the claim every 30 seconds whatever happens to the client,
  and releases it when it ends: in the installing transaction, or after a refusal or a failure.
  A process that dies leaves a claim that lapses within `JOB_STALE_MS` (15 minutes), with the
  failed attempt and its offer untouched. The leased row is `failed`, so lease reconciliation and
  a build's own finalize and fail fencing never act on it.
- **Its claim is one of the owner's job slots.** A recovery's download and decode can hold a
  worker for minutes, so the claim's job row is admitted like any job: in the same transaction,
  after the attempt and busy checks, it takes the owner's job-slot lock and counts the owner's
  in-flight jobs (`claimOwnerJobSlot`, `server/db/job-slots.ts`) — ordinary jobs and other
  characters' recoveries alike, one count against `MAX_CONCURRENT_JOBS_PER_USER`. A full cap
  answers `job_cap` and inserts nothing. The lock order is the `characters` row, then the
  job-slot lock, then nothing; the lock's other taker, a route's job start (`claimJobSlot`), holds
  no character lock.
- **A permanent answer withdraws the offer.** When the provider shows the output can never be
  fetched, the failed `images` row gets `recoveryUnavailableAt`, written owner-scoped and only
  while the row is still `failed`; retention's `failedAt` clock is untouched. The answer is
  `expired`. So are fetched bytes sharp cannot decode, or cannot encode as the stored webp: the
  provider serves the same bytes every time. Any other failed fetch, and any failure after the
  bytes decode — the disk, the database — answers `unavailable` and leaves the offer standing.
- **The bytes take the render's own shape.** They are the provider's original, so they cross the
  output-shape decision a live render of the same request makes (`shapeProviderOutput`, from the
  failed row's recorded `meta.render.shape`), then the one webp writer, as a NEW `reference_view`
  row. A render whose process died mid-download recorded no shape, so the view's own request
  stands: 3:4 on the `variant` task with nothing expected back, which crops the decoded image
  toward 3:4 unless it is already there. The new row carries the failed row's prompt, source image
  and meta minus its failure state (`error`, `failedAt`, the render lease, `recoveryUnavailableAt`),
  plus `recoveredFrom` (`imageId`, `workflowId`, `blobId`). The crop it performed is recorded in
  `meta.render.shape` the way a render records one, or under `recoveredFrom` when the failed row
  recorded no shape.
- **The commit re-checks everything under the character lock**, that the recovery's own claim is
  still live (a lapsed claim installs nothing and answers `unavailable`), and that the failed
  `images` row is still linked. The same attempt goes `failed` → `ready`, unreviewed,
  `method: rendered`, its failure, verdict and review stamp cleared and its review revision
  advanced, its recorded upstream and body-image set unchanged, pointing at the copy, which goes
  `ready` with its byte count in the same transaction that releases the claim. A refusal or a
  throw after the copy exists deletes the copy; the failed original is never deleted.
- **It is admitted as image work and charges nothing.** The route rides the image lane's rate
  bucket (`image_generate`) and, before the recovery starts, sheds under image-lane backpressure —
  a tripped image lane, or the queue at `QUEUE_DEPTH_CEILING` — with a 503 and `Retry-After`. That
  queue-depth shed is the global ceiling, the same one every render route applies; the claim row
  counts toward the queue depth while it is live. A full job cap is the shared 429
  `too_many_active_jobs`. Neither refusal writes anything, so the failed attempt and its offer
  stand for another try. No budget is charged and no workflow is submitted. Its one job row is its
  own claim, which the character's media jobs show as reference-view work for that slot.
- **The offer lasts as long as the failed `images` row.** The failed-row retention
  ([../asset-registry.md](../asset-registry.md) §Retention) deletes it a day after the failure, the
  foreign key nulls the link, and the offer ends; a download that lands after that answers
  `expired`. It ends sooner when the provider no longer keeps the output.

## Selection — which view a render sends

A scene render asks the sheet for the view that matches the shot it is about to make. The
question is pure (`selectReferenceView`, `contracts/images/reference-views.ts`) and resolves
two axes independently: the angle from the camera, the wardrobe from the subject's coverage.
Neither vetoes the other.

The **angle** comes from the RESOLVED camera — `SceneRenderPlan.camera`, after the plan has
spent every evidence gate and a surviving staging entry has already overwritten it:

| Resolved shot                                         | Angle           |
| ----------------------------------------------------- | --------------- |
| orientation `away`                                    | `back_full`     |
| orientation `away_glance_back`                        | `back_full`     |
| orientation `profile`                                 | a side, below   |
| orientation `three_quarter`                           | none            |
| `toward_viewer` at `full_figure` or `wide`            | `front_full`    |
| anything else                                         | none            |

"None" is today's behavior, unchanged: the front-facing portrait keeps anchoring the shot.
A three-quarter turn is deliberately none — there are **four angles, not six** (owner ruling),
and neither the front nor a side depicts an oblique turn honestly.

**Which side a profile shot takes is decided from a key, not picked.** `profile` says side-on
and nothing about handedness, so a random choice would flip a character between her left and
her right in two consecutive images of one conversation. The side is the parity of
`fnv1a32(sideKey)` — even is `side_left`, odd is `side_right` — and the caller passes the
character id joined to the chat id, so one character keeps one side for a whole conversation.

The **wardrobe** comes from the subject's own computed coverage — the same `RegionExposure` the
prompt derives its exposure claims from, never a manual flag. `bare` requires the torso AND the
pelvis both reading `bare` and the lane's intimate allowance; everything else is `clothed`.
**Default-shut in both directions**: a partial undress, a sheer region, coverage nobody computed,
and a lane without intimate allowance all take the clothed view. The threshold lives in that one
function.

## Consumption and reference ordering

`loadConsumableReferenceView` (`server/images/reference-view-consume.ts`) is the only way a
render gets a view's bytes. It is owner-scoped, it reads the store's own `consumable` verdict
rather than recomputing it, and it holds the character lock across the current plan projection and
the owner-scoped asset read. No lane queries the `reference_view` kind by hand.

- A view enters the render's reference list as an **optional identity reference** for the member
  it depicts, ordered after the required identity anchors and before the place, then cut to the
  model's reference capacity like everything else.
- **One exception:** on a model with a single reference slot, a view whose angle hides the face
  replaces its member's anchor instead of losing to it (owner ruling). A portrait's face locks
  nothing in a shot taken from behind, and the substitute is derived from that same accepted
  portrait.
- The prompt introduces the extra image in the angle registry's own words — "seen from behind,
  the same person" — because two identity images bound to one subject otherwise say only that
  both show her, and two photographs of one person read as two people
  ([../prompt-programs.md](../prompt-programs.md) §Reference slots).
- **A missing view is never an error.** Nothing built, unreviewed, rejected, stale, unreadable
  bytes, no capacity: every one of them degrades to the front-anchored render with an INFO
  diagnostic. The feature may not turn a missing reference into a missing image.
- **A shot with no matching angle degrades silently.** Nothing was wanted, so nothing is
  reported: a three-quarter turn, a medium front shot and every other unmatched shot are the
  ordinary case, and a line on each would bury the misses that are worth reading. Only a view
  that was WANTED and could not be sent is diagnosed.
- **A consumable view still says which appearance it depicts.** The load hands back the
  appearance revision stamped on the view's own asset row, from the same locked read that
  produced its bytes, and the render's prompt seam decides from it how much of the person that
  image is authoritative for ([../character-prompts.md](../character-prompts.md) §Identity on a
  reference-anchored render). Consumability is a different question: it asks whether the view
  was rendered from the portrait the character has accepted right now, and the accepted portrait
  is exactly the thing that can be out of date.

Every scene render that sent one records `images.meta.referenceViews` at reserve time, beside
the camera and staging that asked for it: one entry per view carrying `characterId`, `angle`,
`wardrobe`, `imageId`, `sourceImageId` and `substitutedAnchor`. It follows the identity
provenance's honesty rule exactly — a fallback rung that dropped the view records none — and the
lightbox's admin-only panel renders it ([../../ui/conventions.md](../../ui/conventions.md) §Image lightbox).

## Hidden everywhere

`reference_view` is a `HIDDEN_IMAGE_KINDS` member ([../asset-registry.md](../asset-registry.md)): it
is absent from the portrait strip, the Gallery, entity cloning, the file route's public widening and
the storage quota. Its owner reads the bytes through the ordinary owner file route, which is how the
studio's grid displays them. The body images the views are built with are the hidden
`body_reference` kind, under the same rules, and never a scene's reference
([body-reference-images.md](body-reference-images.md)).

## Routes

| Route                                                 | What it does                                                                              |
| ----------------------------------------------------- | ----------------------------------------------------------------------------------------- |
| `GET /api/characters/:id/reference-views`             | `{ set, planned, bodyReferences }` — every slot, and the body images with their routes    |
| `POST /api/characters/:id/reference-views/build`      | Claims every ready `missing` / `failed` / `stale` slot; reports each target outcome       |
| `POST /api/characters/:id/reference-views/regenerate` | `{ targets }` — claims named slots; `queued` / `busy` per target; 409 `waiting`           |
| `POST …/reference-views/:angle/:wardrobe/regenerate`  | The one-target form of the batch route above                                              |
| `POST …/reference-views/:angle/:wardrobe/upload`      | `{ dataUrl }` ⇒ `{ view, dependents }`, the slot settled synchronously                    |
| `POST …/reference-views/:angle/:wardrobe/review`      | `{ attemptId, expectedRevision, verdict, feedback? }` ⇒ `{ view, dependents }`            |
| `GET …/reference-views/:angle/:wardrobe/history`      | `{ entries, retentionDays, currentAttemptId, currentRevision }`                           |
| `POST …/reference-views/:angle/:wardrobe/restore`     | `{ attemptId, expectedCurrentAttemptId, expectedCurrentRevision }` ⇒ unreviewed candidate |
| `POST …/reference-views/:angle/:wardrobe/recover`     | `{ attemptId }` ⇒ the failed attempt's paid output, unreviewed; uncharged                 |

All routes are owner-only and rooted at the character. A slot the registry has no entry for is a 404.
A plan-withheld regeneration is refused whole before anything is charged. A review, restoration,
recovery, or upload that loses eligibility after its initial read returns a recoverable 409
`ineligible`. A recovery's other refusals are `not_found`, `changed`, `busy`, `incompatible`,
`unavailable` (transient: the offer stands, and the owner can try again) and `expired` (the paid
output is gone and the offer is withdrawn) — §Recovering a paid output. It also answers 429
`too_many_active_jobs` when the owner's job cap is full and 503 `temporarily_unavailable` while
the image lane sheds; neither touches the attempt or its offer.
`dependents` is the queue outcome of what that write unlocked (§Cost and slot leases): nothing
queued for a rejection or an undo. Withheld slots read `ineligible`. `bodyReferences` is the
character's body images with `routes` — whether the image model a build would use right now sends
them to dressed and to undressed views; their own routes are in
[body-reference-images.md](body-reference-images.md) §Routes.

## Diagnostic codes

| Code                                          | Meaning                                                       |
| --------------------------------------------- | ------------------------------------------------------------- |
| `images.reference_views.build_failed`         | One view's render failed; the rest of the build continues     |
| `images.reference_views.not_accepted`         | The build ran against a character with no accepted portrait   |
| `images.reference_views.source_unreadable`    | The accepted portrait's bytes could not be read               |
| `images.reference_views.visual_cut_failed`    | A view's cut would not assemble; the row fails before spend   |
| `images.reference_views.provider_unavailable` | No image provider is configured, so nothing was rendered      |
| `images.reference_views.unknown_view`         | A stored row names an angle or wardrobe the registry dropped  |
| `images.reference_views.budget_refused`       | Admission refused a build; an approval that queued it stands  |
| `images.reference_views.lease_expired`        | An interrupted slot was reclaimed and is ready to retry       |
| `images.reference_views.view_unavailable`     | A wanted view could not be sent; the render goes on unchanged |
| `images.reference_views.dropped_for_capacity` | A consumable view did not fit the model's reference capacity  |
| `images.reference_views.upstream_unapproved`  | A queued view's upstream is no longer approved; nothing ran   |
| `images.reference_views.output_recovered`     | A failed view's paid output was installed with no new render  |
| `images.reference_views.output_expired`       | A failed view's paid output is gone; its offer is withdrawn   |
| `images.reference_views.output_unavailable`   | A paid output was not recovered this time; the offer stands   |

The body-image codes, `images.reference_views.body_reference_dropped` among them, are in
[body-reference-images.md](body-reference-images.md) §Diagnostic codes.
