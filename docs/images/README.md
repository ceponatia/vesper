# Images

The full image suite: avatar generation, reference editing (identity-locked portrait variants),
character-chat scene images, and entity art. All assets are rows in the `images` table with files
under `data/` — one registry, one serving route, one lifecycle.

## Which tree owns what

Image documentation lives in four top-level folders, one per system, and they do not overlap:

| Folder                                           | Owns                                                                                  |
| ------------------------------------------------ | ------------------------------------------------------------------------------------- |
| [images/](README.md)                             | The suite itself: providers, the asset registry, the generation lanes, identity packs |
| [image-models/](../image-models/README.md)       | Model-family behavior and the per-model provider reference pages            |
| [image-generator/](../image-generator/README.md) | The admin raw prompt/model bench: one-off runs against any registered model           |
| [image-lab/](../image-lab/README.md)             | The admin experiment bench: evidence-bearing experiment kinds and control fixtures    |

The distinctions that decide where something belongs:

- **`images/` versus `image-models/`.** `images/providers/` owns what the *system* does with a
  model — the row, the probe, the profile, the render intent, the transport.
  `image-models/features/` owns the provider-neutral capability vocabulary and
  `image-models/models/` owns what a specific pinned version measured. A fact about one model's
  behavior at a version belongs on its model page; a fact about how any model is called belongs
  here.
- **`image-generator/` versus `image-lab/`.** Both are admin benches that share the registry,
  capability and render stack, and neither imports the other. The Generator runs an authored
  prompt against any registered model with capability-bound controls and no evidence rules; the Lab
  runs narrow experiment kinds that each require durable evidence — a reviewed fixture, a bound
  identity, a prior run.

Paths stay where they are: the four folders are siblings under `docs/`, not nested under
`images/`.

## Where the code lives

The [image-system package guide](../../packages/image-system/README.md) owns the
portable API and its implementation map. `apps/web/src/server/images/` owns
Vesper's game-state projection, authorization, persistence, image jobs, and
identity-pack and lab lifecycles. The application's AI gateway configures
provider bindings.

- Asset writes and reads: [reservation and lifecycle](../../apps/web/src/server/images/assets.ts),
  [storage](../../apps/web/src/server/images/asset-storage.ts),
  [deletion](../../apps/web/src/server/images/asset-deletion.ts), and
  [sweeps](../../apps/web/src/server/images/asset-maintenance.ts).
- Dispatch: [catalog](../../apps/web/src/server/images/image-model-catalog.ts),
  [render intent and LoRA binding](../../apps/web/src/server/images/render-intent.ts), and
  [gameplay dispatch](../../apps/web/src/server/images/gameplay-image-system.ts).
- Character media: [avatars](../../apps/web/src/server/images/avatar.ts),
  [variants](../../apps/web/src/server/images/variants.ts),
  [reference view state](../../apps/web/src/server/images/reference-view-store.ts),
  [reference view recovery](../../apps/web/src/server/images/reference-view-recovery.ts), and
  [owner-scoped job status](../../apps/web/src/server/images/character-media-jobs.ts).

The application [image entrypoint](../../apps/web/src/server/images/index.ts)
installs identity-pack and reference-view maintenance callbacks. Outside callers use
that interface; leaves within the folder use their owning siblings. An internal
export is not automatically an authorized route or a public package API.

## Reading order

| Doc                                               | What it covers                                                                           |
| ------------------------------------------------- | ---------------------------------------------------------------------------------------- |
| [providers/](providers/README.md)                 | Replicate: model rows, probing, task profiles, render intents, transport                 |
| [asset-registry.md](asset-registry.md)            | `images` rows and files: row-before-file, serving gate, deletes, sweep                   |
| [pipelines/](pipelines/README.md)                 | The lanes: avatars, variants, chat scenes, selfies, anchors, entity art                  |
| [prompt-programs/](prompt-programs/README.md)     | Plain-English end-state guide: components, behavior, testing, and worked examples        |
| [prompt-programs.md](prompt-programs.md)          | Technical reference: world digests, positive claims, guarded negatives, endpoint dialect |
| [character-prompts.md](character-prompts.md)      | The character seam: projection, cast, references, identity anchor                        |
| [identity-packs.md](identity-packs.md)            | Derived face crops: derivation, lifecycle, surfaces, trial harness                       |
| [render-advisories.md](render-advisories.md)      | Advisory render-quality signals: thresholds, owner review, the comparison record         |
| [media-jobs.md](media-jobs.md)                    | Owner-scoped portrait, variant, identity, and reference job status                       |
| [video-lab.md](video-lab.md)                     | Hosted Video Lab, durable history, and retired Runpod transition                          |
| [vision.md](vision.md)                            | Models reading stored images: portrait→attributes, chat photo reads                      |

## Demo mode

No keys means an SVG monogram placeholder — a deterministic gradient from the entity name — saved
through the same registry path and flagged `meta.demo: true`. Every pipeline is exercisable in the
automated test suite.

## Adding a pipeline

A new generation kind is a new `images.kind` value plus a job type plus a lane module in
`server/images/` that compiles its prompt — a character-bearing lane through the character seam
([character-prompts.md](character-prompts.md)) — run through the **shared pipeline shell**: `runImagePipeline`
(`images/assets.ts`), which owns the reserve → generate → save-or-fail → log sequence in exactly one
place. Never copy a neighbouring lane.

The lane supplies its row (`CreateImageAssetOptions`), a `produce` returning bytes or a structured
failure, and hooks:

- `failedPrecondition` — fail the reserved row with no event or diagnostic when the source entity is
  gone;
- `afterReserve` — row-scoped writes, such as the scene lane's `image_references`;
- `onReady` — pointer writes once the file exists;
- `onSettled` / `onThrown` — the lane's own event-log payloads. The event log stays **per-lane** by
  ruling; a lane without one, like the chat anchors, gains none;
- `failureDiagnostic` — the warn code a thrown generation failure records. Every generating lane
  carries one: `images.avatar.generate_failed`, `images.variant.generate_failed`, and the entity and
  chat-anchor codes.

Use `generateChecked` for any prompt-composition step; the shell's `saveImageBuffer` owns the atomic
write.

Shared leaf helpers, never re-rolled: `unwrapReplicateImage` (a provider result → bytes-or-throw
with the caller's fallback text),
`runGameplayImage` (dispatch for gameplay through the [image-system binding](providers/render-intents.md)),
`readImageBytes` (row bytes
or null) and `imageMeta` (jsonb narrowing) from `asset-storage.ts`,
`purgeImagesWhere` from `asset-deletion.ts` (caller-owned delete predicate — see
[asset-registry.md](asset-registry.md)), `runInBatches` (`@/lib/batches` — the batch buttons' loop),
and `fnv1aHex` / `fnv1a32` (`@/lib/hash`, a barrel over `@vesper/contracts` — cache keys and seeds,
golden-pinned; never re-roll a hash).

Update the relevant doc in this folder in the same change.
