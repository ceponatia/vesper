# On-demand Runpod worker

The Runpod session is an explicit, owner-admin tool in **Settings → Runpod worker**.
It does not register a gameplay model, start compute on an ordinary image request,
or replace Wan or Seedream. The hosted provider paths are unchanged. The Video
Lab on this page composes shots without exposing the ComfyUI canvas.

## Authority and boundaries

- The app owns operator authentication, the paid start permit, the reference read,
  and durable publication to admin Files. Each app environment uses a dedicated
  Runpod scope and one configured operator account. The **Start paid GPU** action
  is required, even if the worker is a replacement for an unavailable GPU.
- The worker owns one serial slot, one private ComfyUI process for the session,
  and temporary render files. ComfyUI listens on loopback only. Runpod exposes
  the authenticated worker API, not ComfyUI, SSH, or Jupyter. Each render
  gets an independent copy of the selected pinned workflow, a normalized
  reference, generated seeds and its own input/output paths. Only the completed
  receipt and expected output node can publish a result. Requests cannot set
  graph nodes, model paths, provider URLs, or output filenames.
- The database singleton records the managed name and eventual pod ID before and
  after the paid create. It contains no media or secrets. A definitive rejection
  releases the permit. An uncertain create retains the permit; a second Start
  cannot spend while that uncertainty remains. The provider-side capacity queue
  is never enabled.
- The lease and Dockerfile are independent from the main Fly container. The app
  must use a digest-pinned worker image rather than a mutable registry tag.
  Enablement requires deliberate environment configuration. The session
  uses the singleton lease from migration 0168, so Image and Video cannot
  be started together. Video Lab and startup recovery also require
  migrations 0169 and 0170 on the app database. Migration 0169 creates
  `runpod_video_runs`, one row per video job. `owner_id` references `users`
  and the row is removed with that user. Reservation stores the worker name,
  submitted settings, and SHA-256 digests of the normalized frames. `metrics`
  and `saved_at` stay null until the MP4 is durable, and
  `runpod_video_runs_saved_metrics` requires them to be present or absent
  together. Saved rows are indexed by owner and `saved_at`
  (`runpod_video_runs_owner_saved_idx`). Migration 0170 adds nullable
  timestamps on `runpod_worker_lease`: `provider_seen_at` when the pod has
  been seen at the provider, `ready_at` after a verified Ready observation,
  `termination_requested_at` when termination is claimed, and
  `last_termination_attempt_at` for the latest termination attempt.

## Operation

1. Select **Start GPU**, then choose **Video** (default) for LTX-2.5
   video recipes or **Image** for Qwen Image Edit 2511, the idle shutdown
   setting, and a maximum of 1 or 2 hours. Confirm **Start paid GPU**.
   Ordinary image generation remains on hosted APIs. The selected profile
   remains fixed until this pod shuts down.
2. Wait for **Ready**. Runpod placement and image extraction can take
   several minutes; the app waits up to 15 minutes for the initial gateway
   connection before automatic startup cleanup can act. Authentication and
   incompatible status errors are surfaced immediately. The worker then
   distinguishes model file checks from ComfyUI startup; neither means the
   weights have been loaded yet.
   Compose the next shot in **Video Lab** even before starting a session.
   Choose **Animate a still**, **Text to video**, or **Start and end frames**.
   Select ready images you own, use Files, or upload PNG, JPEG, WebP, or AVIF
   frames up to 4 MiB each. Choose a frame-size preset and a duration at 24
   fps. The 5-second presets use smaller dimensions to limit GPU memory.
   Frames are center-cropped as needed and guide the result, rather than being
   pasted in pixel for pixel. The generated clip includes the model’s audio.
   A compatible Video worker must be Ready and private recovery storage
   configured before a Video Lab render can start. Legacy pulls without a
   recovery-aware worker use the old direct-import path only. Settings
   changes apply to the next job, never to a job that already holds the slot. One ComfyUI process handles successive jobs;
   actual GPU residency depends on ComfyUI's memory management.
3. The worker tells Vesper when a result is ready. Vesper verifies the callback
   against that worker and job, copies the output to Files, then acknowledges it.
   Play or download it from **Clip history** or Files. It survives worker
   shutdown. **Reuse settings** restores the recipe, prompt, frame sources,
   dimensions, duration, and seed without launching or submitting a render.
   If an input was deleted, choose a replacement. If the clip was removed from
   Files, history still carries its settings but cannot play the missing file.
   If automatic import fails while the local output is available, use
   **Save result to Files**. For a Video Lab job staged to private recovery
   storage, **Recover clip** reads and verifies the same output even when the
   pod is gone. Recovery never submits a render. Keeping the page open is not
   required to render, import, or watch for startup failure. The worker clears its exact Comfy
   history and temporary paths for each completed job and keeps the result
   file until Vesper confirms it is durable. Files uploads and results remain
   in Files until the operator removes them. If submission is unconfirmed,
   reconcile the job or stop the worker; don't start a second render on a guess.
4. The default idle shutdown is 15 minutes from first readiness or from the
   last settlement (including durable save or confirmed failure). An active job,
   upload, or pending import is not idle. **Idle shutdown** can be edited
   per session (5, 15, 30 minutes, or Off); editing and browser polling do
   not reset elapsed idle time. **Stop GPU** and the maximum session duration
   both close admission and drain accepted work before termination. The
   maximum begins at the recorded paid launch attempt before the provider
   accepts it, so provisioning time counts and renders never extend it. The
   deadline is not a hard billing cutoff: a render and its import may finish
   after it. An unimported result expires after 10 minutes once there are no
   active readers. Independently bounded watchdog deadlines prevent hung
   starts, renders, or readers from extending a session indefinitely.

The still-image settlement uses the image-system pinned execution/result boundary.
The pilot’s model record is not selectable elsewhere. Admin Files owns the durable
result and can import a PNG onto the existing reusable Image Generator shelf.
Video is a downloadable MP4, not a gameplay asset. Owner-scoped rows in
`runpod_video_runs` record the versioned recipe, source references and
normalized hashes, exact seeds, graph digest, and measured MP4 properties
before the worker releases the output. The signed callback is still bound to the active worker and job.
Both original inputs and outputs should be treated as private project data; review the provider and storage
terms before testing with anything other than synthetic fixtures.

## Browser-independent startup cleanup and output recovery

- The always-on Fly app resumes maintenance from its database lease on boot.
  A verified Ready observation is persisted before app admission. The startup
  cleanup can claim only an expired lease that has never been made Ready; an
  atomic database claim prevents two Machines issuing simultaneous Deletes.
  It verifies the exact name and pod ID again and drops the lease only after
  the provider reports that pod gone or terminated. An ambiguous Create or
  a returned ID that never became visible stays locked rather than opening
  another Start.
- A formerly Ready worker that becomes unreachable is not automatically
  force-terminated by startup cleanup. Use graceful **Stop GPU** while the
  worker is reachable. For an unreachable, verified worker, **Force stop**
  requires separate confirmation for that exact lease; transient work that has
  not reached storage may be lost. Check the provider if termination is
  unconfirmed. An idle app with no lease does not poll Neon. A bounded
  maintenance window expires without clearing unresolved provider identity.
- Video Lab writes one private recovery object per accepted job to a dedicated
  AWS S3 bucket outside the model mount. The worker gets only an expiring
  signed PUT that cannot replace an existing object; it never receives
  S3 credentials, read or list permissions, or a write path for weights.
  The app verifies job identity, MP4 size and checksum, and effective video
  parameters before publishing recovered bytes under the original run ID.
  A failed staging upload is reported separately; direct callback import
  remains available while the worker still has the output.
- The independent recovery bucket expires uploaded objects after seven days.
  Once Files and history have the receipt, no re-render or further storage
  access is needed to find that result. A confirmed terminal render failure
  can leave the worker warm only when its ComfyUI queue is known empty.
  Ambiguous acceptance, queue state, or cleanup still drains and shuts down.

## Operator setup

The following are operator procedures for an explicitly authorized rollout.
The default code path is disabled. No key belongs in the repository or browser.

| Setting | Purpose |
| --- | --- |
| `VESPER_RUNPOD_ENABLED` | Only the exact value `true` enables Runpod |
| `VESPER_RUNPOD_OWNER_ID` | ID of the sole permitted admin |
| `VESPER_RUNPOD_API_KEY` | Server-side Runpod key with pods read/write in the pilot scope |
| `VESPER_RUNPOD_WORKER_SECRET` | Random server secret (at least 32 characters); derives a scoped token per worker |
| `VESPER_RUNPOD_SESSION_IMAGE` | Private warm-session worker from this version of the Dockerfile, pinned by digest; required for new starts |
| `VESPER_RUNPOD_IMAGE` | Legacy pilot digest; permits reconciliation of an existing lease but cannot start a new session |
| `VESPER_RUNPOD_REGISTRY_ID` | Optional Runpod registry credential ID for private images |
| `VESPER_RUNPOD_GLOBAL_VOLUME_ID` | Runpod Global Volume ID for the model files |
| `VESPER_RUNPOD_EXTERNAL_VOLUME_ID` | Runpod Enterprise External Volume ID for a private S3 bucket |
| `VESPER_RUNPOD_VOLUME_ID` | Runpod network volume ID; optional alternative to S3 |
| `VESPER_RUNPOD_DATA_CENTER` | Required exact data center for a network volume; optional placement restriction for Global or External Volume |
| `VESPER_RUNPOD_GPU` | Exact GPU catalog ID; defaults to `NVIDIA L40S` |
| `VESPER_RUNPOD_WATCHDOG_SECRET_NAME` | Name of a separate Runpod Secret holding the pod termination key |
| `VESPER_RUNPOD_CALLBACK_URL` | The Vesper environment’s HTTPS URL ending in `/api/runpod-worker/complete` |
| `VESPER_RUNPOD_SPOOL_BUCKET` | Dedicated private AWS S3 recovery bucket, without dots |
| `VESPER_RUNPOD_SPOOL_REGION` | AWS region of that recovery bucket |
| `VESPER_RUNPOD_SPOOL_ACCESS_KEY` | Dedicated app-only AWS key for the spool prefix |
| `VESPER_RUNPOD_SPOOL_SECRET_KEY` | Secret for the dedicated app-only AWS key |

- Before enabling Video Lab, create the dedicated bucket with Block Public
  Access, encryption at rest, TLS-only access, and the seven-day expiration
  policy on `runpod-video-spool/v1/`. Give the app credential only
  `s3:PutObject` and `s3:GetObject` on that prefix and no delete permission.
  Require `If-None-Match: *` for writes. Fly is the only place to store the
  credential. Check the signed upload and recovery read with a synthetic
  object before any paid GPU test. Runpod Global Volume lacks an off-pod S3
  API and is not the recovery store. The spool settings are separate from the
  model-staging bundle and never go in Runpod.
- Verify the GPU price and availability before launch. Start with one 48 GB
  GPU. The pod mounts exactly one configured model store at /workspace; and
  all storage modes use the same worker image and model files. A native network
  volume remains billable while the GPU is off.
- Build with `docker build -f ops/runpod/Dockerfile .` from the repository root and record
  the resulting digest. The model files are not in the image. Ensure it runs the
  configured CUDA runtime and contains both workflow exports.
- Use `python3 ops/runpod/model_manifest.py stage <local-models-dir>` to download
  pinned model files and verify sizes and hashes. LTX gated weights require an
  authorized Hugging Face account/token (`HF_TOKEN`) during staging only. Upload
  the files under `models/` in the mount root, verify the remote byte counts,
  then upload `models/.vesper-models-v1.json` last. Pass `--profile video` or
  `--profile image` to stage just one recipe. Preserve valid staged files and
  their receipt when adding the other profile. Worker readiness checks the
  receipt and sizes for the selected recipe without downloading or hashing
  weights on startup. Both recipes use the same immutable worker build.
- For a [Global Volume](https://docs.runpod.io/storage/globalvolume/overview),
  keep the first pilot within the account-wide storage allowance and account
  for read and write request charges. Stage from a dedicated, temporary Pod
  that mounts the volume, not from the Vesper renderer. Use a single writer,
  verify the sizes and hashes in place, and publish the readiness receipt
  last. Do not rely on atomic file renames on the mount. Terminate the staging
  Pod before starting the renderer. Keep approval and a spending cutoff for
  each paid staging or rendering session.
- For Enterprise S3, use a private bucket or dedicated prefix, with public access blocked.
  Register it as a [Runpod External Volume](https://docs.runpod.io/storage/external-volumes)
  with a separate read-only key scoped to that location. Give write access only
  to the staging operator, not the worker. Fly needs only the External Volume
  ID; do not put the model-store AWS keys in Fly, the worker environment, or the registry image.
  Compare cold and repeat render time and AWS transfer usage before making S3
  the long-term default. A new pod starts without a local weight cache.
- For a native network volume, select an exact GPU-compatible data center. Use
  [Runpod's S3-compatible upload API](https://docs.runpod.io/storage/s3-api)
  where available so staging does not rent a GPU.

- The GPU container gets a dedicated termination credential through Runpod
  Secrets. Use the smallest available scope and a dedicated project/account if
  it cannot be limited to disposable pilot pods. Only the watchdog process
  receives it. Check that both pod control and scoped worker authentication work
  before running with private media. Keep the app and watchdog keys separate.
- The graph inputs, exact weights and hashes are in `ops/runpod/workflows`.
  The workflow starting points are the official
  [Qwen INT8](https://github.com/Comfy-Org/workflow_templates/blob/main/templates/image_qwen_image_edit_2511_int8.json)
  and [LTX image-to-video](https://github.com/Comfy-Org/workflow_templates/blob/main/templates/video_ltx2_5_i2v.json)
  templates and the pinned [LTX first/last blueprint](https://github.com/Comfy-Org/ComfyUI/blob/7bc2546c3ce1b54250ad40d6e75e7b9adb557cf9/blueprints/First%20%26%20Last%20Frame%20to%20Video%20%28LTX-2.5%29.json).
  The shared recipe catalog defines required and forbidden media roles and
  size/duration combinations. The worker advertises the exact recipe IDs it
  can execute. It builds only pinned local graphs, encodes the prompt directly
  without an enhancement model, and checks actual H.264 size, frame count, and
  frame rate before publishing a clip. The catalog lives in the web contracts and is copied into the worker build;
  worker execution code and graph assets are kept out of the Fly image. Named parameter and
  media bindings are internal; raw workflow imports are not accepted.
  Model/template existence alone is not evidence that the recipes fit the GPU.

### Measure the first and second video renders

Use a separately approved synthetic test. Record the Runpod GPU, billed rate,
provider creation and termination times, worker image digest, manifest revision
and recipe dimensions/duration. Submit two distinct but matched clips on the
same Video session without restarting or switching profile. Use the
`comfy_ready` and `render_saved` worker log records (or the status while the
worker is still live) and copy the metrics before shutdown. Records contain
recipe checksum, pinned ComfyUI revision, seeds, launch-attempt-to-ready,
execution, and output-to-durable-ack times, not prompts or source paths.

When available, ComfyUI progress events distinguish time to the first sampling
step (includes prompt preparation and model loading), the time between first
and last sampling progress (may include work between the LTX sampler passes),
and a decode-window estimate. Neither the first-step time nor the window is
a pure weight-load or GPU-kernel measurement. Sampled NVIDIA VRAM is an
observed peak, not a guarantee of the true instantaneous peak. Missing
telemetry is unknown, not zero. Verify both Files downloads after shutdown;
record estimated compute at the observed rate and distinguish it from billed
usage. Do not infer weight residency just because the second run is faster.

### Measured results

On 2026-12-06, one 48 GB L40S on Secure Cloud ran the pinned LTX-2.5
distilled INT8 animate-still workflow. Two clips were about three seconds
each (896 × 512, 24 fps, 73 frames), submitted one minute apart. Provider
Create to authenticated Ready was 4m 57s. From submission to durable save,
the cold render took 12m 01s; the warm render took 40s. Time to the first
sampling step includes weight loading and other graph preparation. Sampled
peak VRAM was 45,159 MiB. Both clips remained downloadable after verified
pod shutdown.

At the observed $1.09/hr list price, the cold render interval was roughly
$0.22 of GPU time and the warm render interval was about $0.01. These are
estimates from list price, not billed totals, and exclude worker provisioning.

This proves only the original pinned workflow fit under those settings. New
recipes, longer clips, and higher resolution are unproven. Silent generation
was not tested. Muting the MP4 does not skip audio compute; changing that
needs a different graph and a benchmark.

The 15-minute default idle window allows warm reuse after the cold render.
**Stop GPU** ends a session early once work is done.

### Private GHCR and Global Volume preflight

Run `ops/runpod/preflight.py` against the exact secret-import bytes on stdin.
Choose the expected identifiers independently from the approved rollout
record and the provider consoles, not from the bundle under inspection.
The Fly target must match the approved app and the callback must be
`https://<approved-app>.fly.dev/api/runpod-worker/complete`. The image must
match the approved GHCR digest exactly. This procedure requires the registry
credential ID and the Global Volume ID, not the GHCR read token or a storage
key. Use `--session-worker` for the new `VESPER_RUNPOD_SESSION_IMAGE` setting;
do not move the old digest to that setting. Without the flag, the CLI checks
the legacy pilot bundle only. It admits only ten settings: enabled, owner ID,
control key, worker signing secret, image, registry ID, Global Volume ID,
GPU, watchdog secret name, and callback. Omit other storage settings and
placement overrides. The app supports other configurations, but this
preflight does not validate them.

Use the protected, unchanged export from the approved secret channel. Do not
source the bundle as shell code, commit it, put values on the command line,
or enable shell tracing. The import format is plain ASCII `NAME=VALUE`, one
assignment per line, with LF line endings and no quoting, comments, or padded
values. An exact GPU value can contain interior spaces.

```sh
python3 ops/runpod/preflight.py --session-worker \
  --app "$target_app" --expected-app "$approved_app" \
  --expected-image "$approved_image" --expected-registry "$approved_registry_id" \
  --expected-global-volume "$approved_global_volume_id" --expected-owner "$approved_owner_id" \
  --expected-watchdog "$approved_watchdog_name" --expected-gpu "$approved_gpu_id" \
  < "$protected_bundle"
```

The CLI only checks syntax and agreement with the approved identifiers; it
does not verify credential permissions, existence, private registry access,
deployed settings, or GPU readiness. It never contacts a provider or echoes
the input. The [offline fixture suite](../../ops/runpod/test_preflight.py)
can be run with `python3 -B ops/runpod/test_preflight.py`.

### Apply and verify without starting a GPU

These are first-time wiring instructions. For an existing install, verify
the new image independently and compare against the deployed secret inventory;
apply only the approved session image setting, without regenerating unrelated
credentials. Deploying the app alone will not launch the old worker.

1. Make live changes only for a separately authorized rollout. Confirm the Fly
   app, current Machine image digests and health. Confirm the worker image and
   model readiness receipt have already been verified, the registered GHCR
   credential has read-only access, and no managed GPU pod or pending lease
   exists. Check `fly secrets list --app "$target_app" --json` and abort if
   there are any pre-existing `VESPER_RUNPOD_` settings or any unrelated
   staged changes.
2. After the offline check passes, use [Fly secret import](https://docs.fly.io/flyctl/cmd/fly_secrets_import)
   to stage the same bytes:
   `fly secrets import --stage --app "$target_app" < "$protected_bundle"`.
   Check that only the intended names were staged. Use
   [Fly secret deployment](https://docs.fly.io/flyctl/cmd/fly_secrets_deploy)
   with `fly secrets deploy --app "$target_app"`. This applies secrets using
   the existing Fly Launch Machine image and configuration, without building
   from source. Running Machines restart. Do not substitute `fly deploy`.
3. Confirm all intended settings are deployed, the Machine image digests
   stayed unchanged, and the app is healthy. As the configured owner, open
   **Settings → Runpod worker** and verify **Off**. This confirms app-side
   configuration and an empty lease; the empty-lease path does not contact
   Runpod.
4. In the deployed app environment, use its installed control key from the
   environment to make a separate read-only
   [Runpod pod inventory request](https://docs.runpod.io/api-reference-v2/pods/list-pods).
   Use only HTTPS `GET /v2/pods` on `api.runpod.io`, with a bounded timeout
   and no redirects. Check all pages before reporting a count. Record only
   status and counts, not request headers or response bodies. Do not print,
   copy, or re-enter the key. Confirm there is no active Vesper worker. This
   verifies control-key read access, not private-image boot or GPU rendering.
   No Start or Generate belongs to this check. A separately approved synthetic
   render verifies private-image boot, result delivery, and idle shutdown.

If this first-time import must be reversed, confirm no managed worker is
active or unresolved. Determine the exact names introduced by this change
from the baseline and current secret inventory. Unset only those names
(`fly secrets unset --stage` with the same explicit app), check that no
unrelated change is staged, and apply with `fly secrets deploy`. Verify the
original image, app health, and disabled Runpod feature. Preserve the Global
Volume, private GHCR package, and registered read-only credential.

## Recovery and cost checks

- The supervisor checks the worker heartbeat independently from the Vesper app.
  It terminates its own pod after the idle signal or if startup/heartbeat is
  stranded. Once the container starts, an independent six-minute watchdog
  bounds the worker's bootstrap regardless of the app's placement timeout. It retries termination with bounded backoff and never deletes
  model storage. It cannot protect against a container that never starts,
  provider downtime, or an invalid management secret. Confirm actual compute
  shutdown in the Runpod console.
- The read-only `ops/runpod/audit.py` can check the provider directly from an
  operator machine with a pod-read key and the pilot authentication secret.
  It does not need Vesper or Neon, and reports outstanding, unhealthy, or
  duplicate pods. Check the Runpod console if the independent check fails.
- A refused or unconfirmed Create response shows the Runpod HTTP status
  and, when recognized, its machine-readable code in **Runpod worker**. The
  same diagnostic is in the Fly app logs under `[runpod] create refused or
  unconfirmed`. Raw provider text, request details and credentials are not
  included. If a code is absent, do not assume capacity was the cause.
- If Start is unconfirmed, locate the exact printed managed name in the Runpod
  console. Do not issue more creates to work around the permit. If Runpod
  definitively confirms the pod never started, an authorized operator can
  release only the matching never-seen permit (guard the exact name, stored
  pod ID or null, and null `provider_seen_at` and `ready_at`) from the
  `runpod_worker_lease` table. Never clear the permit to hide an active pod.
- If **Stop GPU** cannot reach the worker, emergency termination in the Runpod
  console can discard transient work. Verify the exact managed pod identity,
  check Files for durable results first, and leave the independent network
  volume in place. Remove the volume separately only when its continued
  storage cost is no longer wanted. Stop the worker before disabling the
  feature or rotating its credentials.
