# API, jobs, and code map

The routes here serve the owner-admin bench. Portrait Studio reads canonical avatar evidence directly
from the [owner-scoped portrait endpoints](../images/pipelines/avatars.md#the-job-and-the-studio).
Applications integrating image execution start with the [image-system package API](../../packages/image-system/README.md).

## Routes

| Route                                                                  | Wrapper                  | Methods              |
| ---------------------------------------------------------------------- | ------------------------ | -------------------- |
| `/api/admin/self/image-generator/uploads`                              | `withOwnerAdmin`         | GET list, POST (201) |
| `/api/admin/self/image-generator/uploads/delete`                       | `withOwnerAdmin`         | POST bulk delete     |
| `/api/admin/self/image-generator/uploads/[imageId]`                    | `withOwnerAdmin`         | DELETE               |
| `/api/admin/self/image-generator/runs`                                 | `withOwnerAdmin`         | GET list, POST (201) |
| `/api/admin/self/image-generator/runs/delete`                          | `withOwnerAdmin`         | POST bulk delete     |
| `/api/admin/self/image-generator/runs/layerize`                        | `withOwnerAdmin`         | POST (201)           |
| `/api/admin/self/image-generator/runs/[runId]`                         | `withOwnerAdminResource` | GET detail, DELETE   |
| `/api/admin/self/image-generator/runs/[runId]/layerize/manifest`       | `withOwnerAdminResource` | GET                  |
| `/api/admin/self/image-generator/runs/[runId]/outputs/[index]/recover` | `withOwnerAdminResource` | POST                 |
| `/api/admin/self/owned-images`                                         | `withOwnerAdmin`         | GET                  |

Everything is self-scoped: models, images, and runs resolve against the requesting admin's own id,
and another owner's run answers the same 404 a nonexistent one does.

The upload POST is synchronous and starts no provider work. It accepts one bounded raster data URL (up to 4 MiB of source image bytes, matching Files import),
runs the shared upload quota/abuse guard, then stores the decoded image through the normal
row-before-file image lifecycle. PNG, JPEG, WebP, and AVIF are accepted; the shared decoder rejects
other MIME types and oversized decoded payloads before they reach Sharp. The stored row has no
entity, character, chat, or scene association and records `source: "generator_upload"` plus the
original filename when supplied. A Files import lands through the same storage function
(`storeReusableImageReference`) with `source: "admin_files_import"` instead.

A Generator upload uses the hidden `generator_output` storage class, but it is not a run output:
no run output record names it. Run deletion removes only the output image ids recorded by the runs
being deleted, so an uploaded reference persists for later selection in the owned-image picker —
and, since #635, in the settings page's own "Reference uploads" panel, until the admin deletes it.

The upload GET, the `[imageId]` DELETE, and the bulk POST are the panel's own surface, scoped **strictly** by
`meta.source in ("generator_upload", "admin_files_import")` on top of the ordinary owner+kind
guard — never by kind alone. A run's rendered output shares the identical hidden
`generator_output` kind and would otherwise be indistinguishable from an uploaded reference; the
`meta.source` filter is the only thing that keeps this surface from ever listing or deleting one.
DELETE removes the row and unlinks the file (the periodic sweep reconciles a straggler); an id that
is foreign, absent, the wrong kind, or a run's own output all answer the same 404. An upload that any
of the admin's runs records in its `inputs` (primary or dedicated) answers 409 `upload_in_use`: a
pending run still has to load it, and a settled run shows it as an input and hands it to Duplicate.
Deleting those runs frees it. Deleting an upload also clears it from the page's mounted new-run form,
so a stale selection cannot submit.

The bulk POST (`uploads/delete`) is the panel's multi-select delete: a body of up to 200 ids, each
passed through the single DELETE's own guards in turn. It answers `{ deleted, inUse }` — the ids
removed, and the ids a run still records as an input, which stay. An in-use upload never fails the
rest of the batch, and an id that is foreign, absent, the wrong kind, or a run's own output is in
neither list, so `deleted` is exactly what went away.

Once the form receives an uploaded image's id, a run treats it exactly like any other selected
owned image — owner-scoped byte loading, preparation, capacity checks, dedicated-field routing, and
provider transport remain unchanged.

The bulk delete takes its ids in a body — a list of them does not belong in a URL — capped at the
list route's own maximum. Both of its statements carry the owner predicate, so an id that is not
this admin's is simply absent from the count rather than refused, and never deleted.

The run POST runs the shared admission guard with `outputKind: "generator_output"` (provider budget
applies, storage reservation skipped), creates the pending row, then starts the `generator_image`
job from the route — a refused job slot deletes the just-created row rather than stranding a
`pending` record that never runs. The page's `?run=<id>` parameter deep-links one run's detail.

The layer split POST takes `sourceImageId`, an optional `prompt`, and an optional
`maxOutputs`. It returns 503 when Layerize is unavailable. When enabled, it
checks provider admission using the requested maximum and starts a
`generator_image` job. The manifest GET downloads `layers.json` for an
owned successful run with a saved manifest. See [Split into layers](runs.md#split-into-layers).

The recover POST takes no body; `[index]` is the output's own 1-based `index` exactly as the wire
and the stored record both carry it, and a value that is not a positive integer answers the same
404 as a missing output. It never submits a workflow and never charges — see
[runs.md](runs.md) §Recovering a paid output for the full rule. On success it answers `{ run }`,
the same shape the detail GET returns; `not_found` answers 404 and every other refusal (`busy`,
`ineligible`, `expired`, `unavailable`) answers 409, each as `{ error: { code, message } }`.

## Code map

| Module                                                        | Owns                                                                                    |
| ------------------------------------------------------------- | --------------------------------------------------------------------------------------- |
| `apps/web/src/contracts/images/image-generator.ts`            | statuses, request/wire schemas, failure codes                                           |
| `apps/web/src/contracts/images/image-generator-upload.ts`     | bounded direct-upload request, and the uploads-panel wire schema (`meta.source` enum)   |
| `apps/web/src/contracts/images/image-generator-outputs.ts`    | the per-prediction output record and its reader                                         |
| `apps/web/src/server/images/image-generator-store.ts`         | run row↔wire, create/list/detail/delete/settle, and the standalone-upload list/delete   |
| `apps/web/src/server/images/image-generator-run.ts`           | atomic claim and prepare-to-settle coordination                                         |
| `apps/web/src/server/images/image-generator-request.ts`       | request validation, exact version, bench profile and persisted preview                    |
| `apps/web/src/server/images/image-generator-provenance.ts`    | capability snapshot and sanitized effective request                                     |
| `apps/web/src/server/images/image-generator-settle.ts`        | sequential renders, output storage and deletion-race cleanup                            |
| `apps/web/src/server/images/image-generator-recovery.ts`      | recovering one output's paid Civitai render, with no new prediction                     |
| `apps/web/src/server/images/image-generator-render.ts`        | shared image-system preview, provider binding and dispatch                              |
| `apps/web/src/server/images/upload.ts`                        | shared safe data-URL decode plus Generator upload storage                               |
| `apps/web/src/server/images/owned-image-reads.ts`             | shared owner-scoped byte readers                                                        |
| `apps/web/src/app/api/admin/self/image-generator/…`           | run and upload routes                                                                   |
| `apps/web/src/app/api/admin/self/owned-images/route.ts`       | sources endpoint                                                                        |
| `apps/web/src/app/settings/image-generator/page.tsx`          | server page (`?run=` idiom)                                                             |
| `apps/web/src/components/settings/image-generator-*.tsx`      | client UI (page, form, list, detail, copy)                                              |
| `apps/web/src/components/settings/image-generator-form/`      | model view data, request assembly, prefill interpretation, reference and control fields |
| `apps/web/src/components/settings/owned-image-picker.tsx`     | general owned-image picker                                                              |

The Generator builds an in-memory bench profile for the exact selected endpoint. The profile
supplies a pass-through prompt strategy, a caller seed policy and the advanced values as provider
overrides. The image-system server API compiles the preview, and the transport's request builder
assembles the dry payload with reference placeholders. Vesper validates and records its sanitized
projection before dispatching the same prepared plan. The preview invokes zero submissions and
writes zero provider receipts. The run POST owns admission and starts the existing job.
