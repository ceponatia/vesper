# On-demand Runpod worker

The Runpod pilot is an explicit, owner-admin tool in **Settings → Runpod worker**.
It does not register a gameplay model, start compute on an ordinary image request,
or replace Wan or Seedream. The hosted provider paths are unchanged.

## Authority and boundaries

- The app owns operator authentication, the paid start permit, the reference read,
  and durable publication to admin Files. Each app environment uses a dedicated
  Runpod scope and one configured operator account. The **Start paid GPU** action
  is required, even if the worker is a replacement for an unavailable GPU.
- The worker owns serial admission, the private ComfyUI process, and temporary
  render files. ComfyUI listens on loopback only. Runpod exposes the authenticated
  worker façade, not ComfyUI, SSH, or Jupyter. Worker requests cannot set graph
  nodes, model paths, provider URLs, or output filenames.
- The database singleton records the managed name and eventual pod ID before and
  after the paid create. It contains no media or secrets. A definitive rejection
  releases the permit. An uncertain create retains the permit; a second Start
  cannot spend while that uncertainty remains. The provider-side capacity queue
  is never enabled.
- The lease and Dockerfile are independent from the main Fly container. The app
  must use a digest-pinned worker image rather than a mutable registry tag.
  Enablement requires deliberate environment configuration. The DB migration
  only creates a new empty table; it does not start a machine or modify other rows.

## Operation

1. Start the GPU and wait for **Ready**. Select an image from admin Files or upload
   a PNG, JPEG, WebP, or AVIF up to 4 MiB. Use only approved reference media.
2. Select Qwen Image Edit 2511 for an edit or LTX-2.5 for a roughly three-second
   clip. The start frame and prompt are the only creative inputs to the video
   recipe. One job per worker is accepted at a time, including its input upload
   and publication. A separate ComfyUI process per job releases one model before
   the other can load.
3. The worker tells Vesper when a result is ready. Vesper verifies the callback
   against that worker and job, copies the output to Files, then acknowledges it.
   Download it from the worker screen or Files. The result survives worker shutdown.
   Use **Save result to Files** if automatic import fails. Keeping the page open
   is not required to render or import. Temporary media lives on the disposable
   disk, not the model volume. Files uploads and results remain in Files until
   the operator removes them.
4. **Stop GPU** closes admission and drains accepted work, including pending
   output import. If no work is queued, rendering, or awaiting import, the worker
   terminates after 15 continuous idle minutes. The timer lives in the worker,
   not in Vesper or Neon. Startup, transfers, render, and unclaimed results have
   separate deadlines, so a stranded job cannot keep the GPU indefinitely. An
   unimported result is eligible for cleanup after 10 minutes; save it promptly
   if Vesper cannot import automatically.

The still-image settlement uses the image-system pinned execution/result boundary.
The pilot’s model record is not selectable elsewhere. Admin Files owns the durable
result and can import a PNG onto the existing reusable Image Generator shelf.
Video is a downloadable MP4, not a gameplay asset. Both original inputs and
outputs should be treated as private project data; review the provider and storage
terms before testing with anything other than synthetic fixtures.

## Operator setup

The following are operator procedures for an explicitly authorized rollout.
The default code path is disabled. No key belongs in the repository or browser.

| Setting | Purpose |
| --- | --- |
| `VESPER_RUNPOD_ENABLED` | Only the exact value `true` enables Runpod |
| `VESPER_RUNPOD_OWNER_ID` | ID of the sole permitted admin |
| `VESPER_RUNPOD_API_KEY` | Server-side Runpod key with pods read/write in the pilot scope |
| `VESPER_RUNPOD_WORKER_SECRET` | Random server secret (at least 32 characters); derives a scoped token per worker |
| `VESPER_RUNPOD_IMAGE` | Private or authorized pullable worker image, pinned by digest |
| `VESPER_RUNPOD_REGISTRY_ID` | Optional Runpod registry credential ID for private images |
| `VESPER_RUNPOD_GLOBAL_VOLUME_ID` | Runpod Global Volume ID for the model files |
| `VESPER_RUNPOD_EXTERNAL_VOLUME_ID` | Runpod Enterprise External Volume ID for a private S3 bucket |
| `VESPER_RUNPOD_VOLUME_ID` | Runpod network volume ID; optional alternative to S3 |
| `VESPER_RUNPOD_DATA_CENTER` | Required exact data center for a network volume; optional placement restriction for Global or External Volume |
| `VESPER_RUNPOD_GPU` | Exact GPU catalog ID; defaults to `NVIDIA L40S` |
| `VESPER_RUNPOD_WATCHDOG_SECRET_NAME` | Name of a separate Runpod Secret holding the pod termination key |
| `VESPER_RUNPOD_CALLBACK_URL` | The Vesper environment’s HTTPS URL ending in `/api/runpod-worker/complete` |

- Verify the GPU price and availability before launch. Start with one 48 GB
  GPU. The pod mounts exactly one configured model store at /workspace; and
  all storage modes use the same worker image and model files. A native network
  volume remains billable while the GPU is off.
- Build `ops/runpod/Dockerfile` with `ops/runpod` as the build context and record
  the resulting digest. The model files are not in the image. Ensure it runs the
  configured CUDA runtime and contains both workflow exports.
- Use `python3 ops/runpod/model_manifest.py stage <local-models-dir>` to download
  pinned model files and verify sizes and hashes. LTX gated weights require an
  authorized Hugging Face account/token (`HF_TOKEN`) during staging only. Upload
  the files under `models/` in the mount root, verify the remote byte counts,
  then upload `models/.vesper-models-v1.json` last. Readiness checks the receipt
  and sizes without downloading or hashing all weights on startup.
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
  ID; do not put AWS keys in Fly, the worker environment, or the registry image.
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
  templates. The pilot uses local nodes only. Check peak VRAM, warm-up, run and
  import time, identity quality, and billed cost per successful clip using a
  separately approved, synthetic hardware smoke test. Model/template existence
  alone is not evidence that the recipes fit the GPU.

### Private GHCR and Global Volume preflight

Run `ops/runpod/preflight.py` against the exact secret-import bytes on stdin.
Choose the expected identifiers independently from the approved rollout
record and the provider consoles, not from the bundle under inspection.
The Fly target must match the approved app and the callback must be
`https://<approved-app>.fly.dev/api/runpod-worker/complete`. The image must
match the approved GHCR digest exactly. This procedure requires the registry
credential ID and the Global Volume ID, not the GHCR read token or a storage
key. It admits only the ten private-pilot settings: enabled, owner ID,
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
python3 ops/runpod/preflight.py \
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
  stranded. It retries termination with bounded backoff and never deletes
  model storage. It cannot protect against a container that never starts,
  provider downtime, or an invalid management secret. Confirm actual compute
  shutdown in the Runpod console.
- The read-only `ops/runpod/audit.py` can check the provider directly from an
  operator machine with a pod-read key and the pilot authentication secret.
  It does not need Vesper or Neon, and reports outstanding, unhealthy, or
  duplicate pods. Check the Runpod console if the independent check fails.
- If Start is unconfirmed, locate the exact printed managed name in the Runpod
  console. Do not issue more creates to work around the permit. If Runpod
  definitively confirms the pod never started, an authorized operator can
  release only the matching permit with a null pod ID from the
  `runpod_worker_lease` table. Never clear the permit to hide an active pod.
- If **Stop GPU** cannot reach the worker, emergency termination in the Runpod
  console can discard transient work. Verify the exact managed pod identity,
  check Files for durable results first, and leave the independent network
  volume in place. Remove the volume separately only when its continued
  storage cost is no longer wanted. Stop the worker before disabling the
  feature or rotating its credentials.
