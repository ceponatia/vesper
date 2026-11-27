# Runs

`image-generator-run.ts` coordinates the claim, request preparation and settlement.
`image-generator-request.ts` completes the pre-spend gates and records the effective
request through `image-generator-provenance.ts`; `image-generator-settle.ts` owns
sequential rendering, output storage and cleanup when a run disappears during rendering.

Canonical avatar evidence is attached to each candidate's image row through the
[portrait pipeline](../images/pipelines/avatars.md#the-job-and-the-studio).

## Runs are immutable records

One run is one row in `image_generator_runs`
([../database/images.md](../database/images.md)): `pending → running → succeeded | failed`.

The row snapshots the model slug at create; the runner re-resolves it against the registry at run
time and writes the exact pinned provider version and the post-preparation `final_prompt` **before**
any provider spend. A settled row is never mutated or re-run — a rerun is a new row citing the
original through `sourceRunId` — with one exception: **a settled run is only ever amended by
recovering an output it already paid for** (§Recovering a paid output), never by anything else.

The `pending → running` claim is a conditional update, and every settle is guarded on `running`, so
two deliveries of one job cannot both reach the provider and a settled row cannot be rewritten. Rows
CASCADE with their owner; the result and lineage pointers are SET NULL, so deleting an output or a
source run never erases the record of what happened.

A run executes under the bench's two-phase prediction budget (8 minutes to start, 3 to render), and
a prediction the provider abandons in the queue — confirmed cancelled without ever executing — is
recreated once. Each is billed only if it actually executes, and every prediction the run created
appears in the row's `providerAttempts` record (outcome, queue and render durations, prediction id),
oldest first. The run detail panel renders this history.

The admin's prompt is the whole positive prompt. The only transformations between the text box and
the wire are the shared model-boundary preparation every registered-model render applies and, when
a curated LoRA is selected, that LoRA's own prompt additions — and the recorded `final_prompt` is
the post-transform text actually sent.

Deleting a run hard-deletes every hidden output image it rendered, in the same call. Deletion is a
**list** action as much as a detail one: every row in the run history carries its own Delete, and
the tick boxes beside them clear a whole batch in one call. Both doors end in the same
confirmation, which names how many records and how many rendered images are about to go — the
record is provenance and nothing brings it back.

## Several images from one request

An ordinary render run asks for **1 to 4 images**, and every extra one is another prediction.
The bench uses one compiled plan, one pre-spend record and one strict request gate, then sends
the same plan for each image. See [Split into layers](#split-into-layers) for the separate operation.

The predictions run one after another — the two-phase budget is built to wait out a cold queue, and
four simultaneous startup timeouts would read as an upstream in trouble when they are one bench
asking for four pictures. A four-image run therefore takes roughly four times as long, and the daily
`provider_image_day` budget is charged four units at admission rather than one.

Nothing about the row changes shape. `result_image_id` keeps naming the **first** image the run
stored — the history thumbnail, the lineage pointer, the FK-SET-NULL target — and so do the
`prediction_id` and `executed_version_id` columns, which describe that same first output. The
siblings are ordinary hidden `generator_output` images, and the run's own record names them one per
prediction: which image each produced, or the code that stopped it. That record is also what the
delete reads, since nothing else points at a sibling. The run detail shows a grid of the lot; a
one-image run keeps the single result tile it has always had, and the history list keeps one cover
thumbnail plus a "×N".

**An explicit seed and a count above one refuse each other.** A fixed seed reaches every prediction,
so the provider would answer with the same picture however many were asked for. The run refuses
pre-spend with `control_refused` rather than dropping the seed or trimming the count — both would
charge for renders nobody asked for. An unseeded run is the ordinary case: no seed key is sent at
all, and the provider varies each prediction itself.

**A run that stored at least one image succeeded.** A prediction that failed mid-fan-out costs its
own tile and nothing else: the images that did render are paid for and on screen, and calling the
run failed would hide them. Only a run that stored nothing settles `failed` —
`output_store_failed` when the provider did render, otherwise `render_failed`. Provider health
hears a lane failure only when *every* prediction failed; one prediction that came back with pixels
is proof the upstream is alive.

The count belongs to the bench. It starts independent predictions and the ordinary create form
refuses native image-set controls. See the [form reference](form.md#what-the-capability-record-decides).

## Recovering a paid output

A Civitai prediction inside a run can succeed and be billed while its output download fails.
Unlike a reference view, a failed bench pass never gets an `images` row of its own — the settle
loop above creates one only for a pass that returned bytes — so the whole offer lives on the run's
own per-pass record in `meta.outputs[]`: `predictionId`, `undeliveredOutputId` and the run's
`modelSlug` are what a fetchable Civitai render looks like, and `recoveryUnavailableAt` on that same
record is this lane's own withdrawal stamp — the per-output counterpart of `paid-output.ts`'s
`PAID_OUTPUT_UNAVAILABLE_KEY`. The offer, its withdrawal and the fetch, decode and shape step are
the shared paid-output rules; this bench owns how a run applies them.

Recovery fills that output's own record (`imageId`, `recoveredAt`) and appends a run-level
`meta.recoveries[]` entry that keeps the original failure — status, failure code, error, finish
time — rather than erasing it. A run that had stored nothing at all becomes `succeeded` and takes
the recovered image as its `result_image_id` and the recovered pass's own workflow as its
`prediction_id` — the column that, like `result_image_id`, names the ONE pass the row's
single-output facts describe, so a fan-out where every pass failed never ends up pointing its
image at pass N while its prediction id still names pass one. A fan-out that already succeeded
through another pass stays exactly as it was. No new run row, no new workflow, and no admission or
budget charge — recovery only re-fetches a render Vesper already paid for.

The first recovered image also supplies the representative `result` with confirmed submission
and the recovered workflow ID. The original result is kept in `meta.recoveries[]` alongside the
original failure. The `attempt` still records the original request.

- **`recoverable`** is persisted as `false` by the runner and by the recovery's own patch — the
  schema's own default, never a real answer the stored row carries — and recomputed on every wire
  read (`toWireImageGeneratorRun`), which is the only value a client ever sees: a settled run
  (`succeeded` or `failed`) whose output still has no image, still names both ids on a Civitai
  model, and carries no withdrawal stamp.
- **The window is the blob's own lifetime on Civitai's side**, not a retention clock Vesper runs:
  bench runs are not swept the way failed images rows are, so Vesper enforces no separate expiry of
  its own — the offer stands until the provider itself can no longer serve the output.
- **The route** (`POST /api/admin/self/image-generator/runs/[runId]/outputs/[index]/recover`,
  [api.md](api.md)) answers `busy` while the run is `pending`/`running`, `not_found` for a bad index
  or a foreign run, `ineligible` for an output that is not a live Civitai offer, `expired` once a
  permanent fetch failure has withdrawn it, and `unavailable` for any other failed fetch — the offer
  stands and a later attempt may still succeed.
- **The install runs under the run row locked**, re-checking the output still has no image before
  writing: a race lost to another recovery still answers `recovered` — whichever copy won is what
  shows — and a run deleted mid-fetch discards the unused copy and answers `not_found`. A copy a
  crash leaves `pending` between the fetch and the install is reclaimed by the image sweep's own
  unleased-row rule ([../images/asset-registry.md](../images/asset-registry.md) §The sweep), exactly
  like any other direct `createImageAsset` caller that does not beat a lease.
- Deleting the run deletes the recovered output along with it, by the same `meta.outputs[].imageId`
  sweep every other sibling output already goes through — recovery changes what that record names,
  nothing about how it is read.

## Outputs are hidden assets

A successful run stores every image it rendered as kind `generator_output`, a member of
`HIDDEN_IMAGE_KINDS` ([../images/asset-registry.md](../images/asset-registry.md), which owns what
that subtracts).

The `provider_image_day` budget and render backpressure still apply, the budget charged one unit per
image asked for — hidden outputs are free of storage accounting, not of provider cost control.

## What a run records about itself

Before submission the run stores a sanitized **effective request** beside the admin's input.
The preview records the provider-shaped fields and values, any planned aspect
field and value, the selected images' planned provider slots and structural fields, and any
planned crop. Submission evidence is separate. Each output records whether a prediction was
confirmed, whether it was refused without a prediction, or whether submission is unknown.
An unknown outcome leaves spend unconfirmed.

Once the provider answers, the run settles the returned pixel dimensions, whether Vesper cropped,
and the prediction and executed-version echoes — from the first stored output, on a run that
produced several — plus one record per prediction naming the image it stored or the code that
stopped it.

The preview uses the transport's request builder. It includes the model's pinned fields,
output format, and reviewed settings. For Civitai workflows it records the step input fields,
yellow-only currency, and manual upgrade mode. Model input validation checks the step input.
Reference placeholders stand in for the files or encoded images the transport prepares for
submission.

The reason for all of it is drift. Vesper keeps one capability record per registered model and
replaces it wholesale on re-probe, so a row saying `guidance = 4` cannot by itself say whether the
provider received `guidance: 4` or `cfg: 4`, and a row saying "3:4" cannot say whether that reached
`aspect_ratio`, reached `size` as `1536*2048`, or was applied by cropping afterwards. Recording the
bound names makes a run's account of itself independent of a capability record that will move. Each
run also freezes the mechanical capability facts it executed under, which is what makes exact replay
possible.

The effective request redacts image bytes, data URLs, and download locators. A curated LoRA is
identified by its library ID. Run detail exposes recovery eligibility and cleanup counts.
The Civitai output blob ID and Wiro task token stay in server-side recovery and cleanup records.

The run detail's **Effective request** panel shows all of it, with the raw sanitized record
underneath.

## Duplicate and variant

An ordinary settled render's detail offers **Duplicate**. The create form opens with the original's
model (when still registered), prompt, ordered primary references and purposes, dedicated inputs,
controls including any explicit seed, and advanced provider values, plus `sourceRunId` lineage.
Nothing runs until submitted, and the original row and output stay untouched.

When the original's pinned version no longer matches the model's current pin, the form says so and
asks which version to run:

- **Use the current registered version** — the ordinary duplicate, recorded as a different arm.
- **Replay the captured version** — the exact historical version, planned against the capability
  record that run stored. The server verifies the version belongs to the same registered model and
  that the stored record genuinely describes it; when it cannot, the run refuses with
  `version_replay_unsafe` rather than pointing today's field bindings at yesterday's weights. The
  current version is never substituted for a replay the admin asked for.

One limit worth knowing: the reviewed settings a handful of known models run with are stated in code
and seeded onto each run's bench profile, not frozen in the capability record, so a replay picks up
whatever the reviewed policy says today. That is deliberate — they exist to correct harmful provider
defaults, and dropping them for a replay would make it less like a real Vesper render, not more.

A raw advanced value may not land on a field one of those settings occupies on the probed version:
the bag is written last, so the run refuses pre-spend rather than letting an advanced key quietly
undo a reviewed correction while the record still names it.

The run detail likewise surfaces a requested-versus-executed version disagreement on any single run.


## Wiro runs

The owner-admin Image Generator lists Wiro models when `WIRO_API_KEY` and
`WIRO_SECRET` are configured and each signed Tool Detail response describes a
supported request. Wiro runs use the provider's current endpoint. An ordinary render task
asks for one image and can include model-specific references as task-scoped
multipart uploads. The bench uses separate tasks when the operator requests several
images. [Settings → Image Models](../images/providers/registry.md) controls availability across compatible workflows.

The [Seedream 5.5 family reference](../image-models/README.md#seedream-55-on-wiro)
owns the four generation and editing endpoints and their two provider profiles.

Vesper records each task token in private server state and checks the task's
terminal status. Wiro files become eligible for deletion when the local output
is readable from Vesper's image store and the run has committed its output
reference. A failed download, invalid image, or unexpected output count keeps
the task's files at Wiro. The run detail shows pending cleanup and allows the
operator to retry the deletion using the same task token. Retrying cleanup
sends neither a generation request nor a reference upload.

If Vesper cannot save a Wiro task receipt, it records `image.receipt_unacknowledged` and stops
submitting further passes. Reconcile the existing Wiro task before generating a replacement.

For a failed Wiro run with retained task receipts, the run detail offers
**Discard failed run**. Confirmation authorizes deletion of the task files at
Wiro. Vesper checks that each task is terminal and removes the run from history
only after Wiro acknowledges every cleanup. If any acknowledgement is missing,
the run and its receipts stay available for retry. Discard preserves local
images.

Wiro's deletion acknowledgement covers the task's uploaded inputs and
generated files. CDN availability is a separate observation and can lag.
Wiro keeps the task record and parameters. Files or copies stored elsewhere
follow the retention rules of the systems that hold them.
[Wiro task file deletion](https://wiro.ai/docs/tasks/#post-task-inputoutputdelete).

## Split into layers

**Split into layers** sends one task to the Wiro Seedream 5.5 Layerize endpoint
from the owner-admin Generator. The action defaults to off. Both the POST and
the worker require the server setting `WIRO_LAYERIZE_ENABLED=true` and the
usual Wiro credentials. Enable it only for an explicitly authorized evaluation
of a representative Wiro response. Wiro bills for this operation and its exact
manifest wire format remains unverified. Existing runs remain readable, and
cleanup and discard use the ordinary Wiro credentials.

The source is one existing owned still image. The
prompt is optional. The maximum returned image count includes the base and
defaults to 3. The bench sends a 1K resolution request and prepares a static
PNG upload from the source. It checks the documented minimum area and aspect
ratio, caps the source at 36,000,000 pixels, and limits both the original and
upload to 30,000,000 bytes. See the [Wiro Layerize constraints](../image-models/README.md#seedream-55-on-wiro).

The run retains the original source and stores the returned base and
transparent PNG layers as hidden outputs in their native formats. It limits
the import to 32 MiB per image and 256 MiB across all images. The run detail
provides a download for each image and a JSON manifest with the canvas size,
saved image IDs, stacking order, placement, and any layer names and
descriptions. Position each layer at its recorded top-left corner on the base
and draw layers in ascending order. Provider locations stay private. Vesper
commits the image rows and manifest atomically, then checks each ready file
against its stored byte count before upstream cleanup. Cleanup retries repeat
that check. A result needs a base and at least one valid layer. Failed imports
retain the receipt and Wiro task files for explicit discard. See the
[Wiro receipt and cleanup lifecycle](#wiro-runs).

The Vesper worker uses the portable [image-system Layerize entry point](../../packages/image-system/README.md#layer-extraction).
The standalone consumer fixture checks the synthetic file mapping, and Vesper's
mocked routes cover owned storage, file delivery, and retention. See the
[provider evidence](../image-models/README.md#seedream-55-on-wiro).
