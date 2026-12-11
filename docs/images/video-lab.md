# Video Lab

Settings → Video Lab is an admin composer for hosted video jobs, separate from
image generation. The initial Wiro binding is [PixVerse Image to Video V6](https://wiro.ai/models/pixverse/image-to-video-v6/).
The endpoint documents text, first frame, and first/last frame modes; 5, 10 and
15 seconds; 360p, 540p, 720p and 1080p; seed and optional audio. Text alone accepts
an aspect ratio, whereas the first image supplies framing for image modes. We send
normal motion and a single clip, including for two-frame transitions. Wiro exposes
the model ID but no pinned revision. This is a documented schema binding and
mocked acceptance, not verified output quality, pricing, or parity with LTX.

The app reuses server-side Wiro credentials. A new run is reserved before one
submit attempt; an uncertain acknowledgement is visible and is never retried
automatically. The persisted receipt lets an admin check and save a pending
result after navigating away. Only a successful [postprocessed Wiro task](https://wiro.ai/docs/tasks/)
can produce a clip. The MP4 is bounded and checked, stored in the existing
managed Files area, and read back before it enters saved history or provider
files are deleted. Cleanup retries do not start another render. Provider input
and output files may be removed; this does not erase the provider task record.

## Rollout from the Runpod pilot

1. Reconcile outstanding Runpod jobs and any existing recovery objects in the
   dedicated AWS spool. Confirm a representative legacy clip and still are
   already in managed Files, and record any interrupted runs that cannot be
   recovered. Do not resubmit them or launch a worker.
2. The forward migration creates a hosted video table without rewriting the
   existing lease or history tables. Deploy only after exact-release CI, with
   hosted credentials already available. The old settings URL redirects to
   Video Lab, and old mutating worker routes cannot dispatch jobs.
3. Read-only history preserves Runpod provenance and original display settings.
   Its reuse action copies the prompt and frames into a current hosted recipe;
   it does not carry over LTX seeds or misrepresent hosted settings as equivalent.
   Keep the temporary legacy read-only spool integration until unreconciled
   results are settled, then remove its Fly variables and cleanup AWS separately.
4. Verify an existing saved clip opens and downloads, a Vesper image path remains
   available, and neither an app start nor an old route can call Runpod. Remove
   confirmed retired Fly worker credentials, but do not change Wiro credentials,
   shared media, or ImageGen. Rollback must not restore the retired credentials
   or recreate the worker. A paid hosted render requires separate approval.
