# The create form

`image-generator-form.tsx` owns form state, model-change resets, and submission. Its
`image-generator-form/` modules own capability view data (`model.ts`), explicit request assembly
(`request.ts`), copy/replay and LoRA compatibility (`prefill.ts`), and reference/control presentation
(`references.tsx`, `controls.tsx`). These owners use the existing Generator contracts and provider
descriptors; Lab retains its own form.

The model-based create form derives its provider fields from the selected model's probed capability
record, never from its slug
([../images/providers/registry.md](../images/providers/registry.md)). Registering a new model
changes this form through its capability record alone, with no code edit.

Everything starts unset: the provider's own defaults rule until the admin explicitly sets a value.

## Model and LoRA names in the pickers

The model must be enabled for this bench in Image models. See
[admin tool availability](../images/providers/registry.md#admin-tool-availability).

The Model select, selected request summary, and run views use the shared
[model label format](../images/providers/registry.md#model-picker-labels).
The model ID stays the option value, and the select disables rows without a runnable pinned version.
Run provenance retains the exact provider versions.

The separate LoRA select lists enabled **library rows** through `imageLoraOptionLabel`. It uses
each row's independently curated `image_loras.label` and removes a repeated compatible model or
Base-family name prefix when present. The curated label, library ID, locator, and compatibility
rules stay with the library row. See the [LoRA library reference](../images/providers/loras.md).

## What the capability record decides

- **Primary references** appear only on a model that can edit. They enter the planner in caller
  order under the neutral `reference` role; an optional per-reference **purpose** is recorded
  provenance only and never changes routing. Explicit primaries are capped at 10 app-side, further
  bounded by the model's own reference capacity.
- **Dedicated structural inputs** (pose / depth / edge / mask / control) appear only for the roles
  the version's probed `additionalImageInputs` bind to their own provider fields. An explicitly
  dedicated selection never falls back to the numbered reference array.
- **Normalized controls** (seed, negative prompt, guidance, steps, edit strength, thinking mode,
  fast mode, resolution tier, custom dimensions, LoRA) are editable only where the active version
  binds a field for them. The image-set controls — `coherentSet`, `outputCount`, `sequentialMode` —
  stay absent, and the server refuses any that arrive. The ordinary form's image count asks for
  separate predictions. See [Several images from one request](runs.md#several-images-from-one-request).
- **Every normalized control's label is the field it is bound to** in the active version's own
  capability record (owner ruling 2026-09-30), not always the literal wire name a request sends —
  a bound field can be a transport alias (the LoRA pair's `civitai_lora_version` /
  `civitai_lora_strength` travel inside the wire `loras` map), or compose into a different payload
  shape depending on the operation (a resolution tier goes out as `width`/`height` on a create).
  The normalized English meaning lives in the hint, alongside whatever the binding itself
  declares (its range, worded `Range min–max`, since a band can be Vesper's own cost rail rather
  than the provider's real ceiling) and whatever "blank sends" fact is actually knowable for that
  control: Vesper's own
  reviewed default when one exists for this control on this model
  (`withReviewedProfileDefaults`/`REVIEWED_IMAGE_QUALITY` — the same table the Image Generator's
  own synthetic bench profile is built through), printed as `Blank sends Vesper's reviewed
  <value>`; otherwise the row's own **reserved** provider-input descriptor's `default`, printed as
  `Default: <value>` (empty defaults — `""`, `[]`, `{}` — are not shown, since that is the shape
  several provider schemas use for "nothing declared"; the reviewed branch has no such gate, because
  a reviewed empty string can be the deliberate value). Whichever fact is known REPLACES the
  control's own generic "blank is the provider default" wording rather than sitting beside it —
  printing both would state two different things about the same blank box, which is exactly how
  `qwen/qwen-image-edit-2511` used to claim its probed `go_fast` default (`true`) while actually
  sending its reviewed correction (`false`). Either way, whatever `description` the descriptor
  records renders verbatim as a reviewed note afterward, exactly like the Advanced-inputs editor
  already reads a **non-reserved** descriptor's `description`. A resolution-tier control is the
  clearest descriptor-note case: on a lane whose edit operation sizes the output from the reference
  rather than an explicit aspect, that fact lives on the row's own `resolution`-bound descriptor and
  surfaces in the Resolution control's hint. The Output-shape control's own aspect-field descriptor
  note (`aspect_ratio` or `size`, from `imageAspectInputField`) surfaces the same way, appended
  after its own fixed "nothing is sent" wording rather than replacing it, since that wording states
  a Generator transport fact no default can contradict. The lookup is generic over every model —
  keyed only by the control and the field it is bound to — so nothing here ever branches on a slug
  to decide what a hint says.
- **The LoRA picker** offers every enabled library row, and pre-fills one case: selecting
  `qwen/qwen-image-edit-2511` fills in the curated "Qwen Image Edit 2511 NSFW all inclusive
  v2.0" row once, because the Generator mirrors the production intimate pairing so an operator
  reproducing the route does not re-pick the row. It is a default, not a lock — the select stays
  free to change or clear, a manual clear survives, leaving and returning re-arms it, and a
  duplicated run carries whatever its source recorded, including a deliberate none. The pairing is a
  named UI preference rather than a derived one: compatibility is a curated library fact that widens
  whenever a row is added or edited, so "the only compatible row" would arm the default wherever that
  arithmetic happened to land rather than where the production route actually pairs.
- **Advanced model inputs** render from the probed `providerInputs` descriptors: non-reserved fields
  of a type the bag can express become typed inputs, while reserved fields — owned by the prompt,
  reference, aspect, control and dedicated plumbing — are listed but not editable. A model
  registered before descriptors existed has none, so it offers no advanced inputs at all and the
  server refuses any sent directly to the API; a re-probe restores them.
- **The prompt** is required only where the version's probed prompt descriptor says so. On a model
  whose schema does not require it, an empty prompt sends no prompt field at all rather than an
  empty string.
- **Images per run** is the one control that is *not* capability-driven — it is the bench's loop
  count, so it appears on every model in the ordinary create form. The form disables Run when a
  seed is set with a count above one, and the runner refuses the same pair before spend.

When the Layerize opt-in is enabled, the owner-admin Generator offers **Split into layers**. Select one existing
owned image and optionally describe which elements to separate. **Maximum output files** includes
the base. See the [layer split run](runs.md#split-into-layers).

## Fast mode is three-state

Unlike every other boolean here, fast mode has three positions: leave it alone, ask for the
endpoint's accelerated sampling path, or refuse it. The wrappers that expose it turn it on
themselves, so "off" is a request rather than silence — and blank stands down to whatever the model
already runs with, which on a reviewed model is Vesper's correction rather than the provider's own
preference.

It is also the one control that may deliberately contradict a reviewed production ruling: an admin
can ask `qwen/qwen-image-edit-2511` for the accelerated path every production lane refuses
([its model page](../image-models/models/qwen-image-edit-2511.md) owns that ruling), because a bench
whose controls only ever agreed with production could not investigate the setting it exists to
question. The ruling is the `fastMode` control, and a run that names it wins: a profile's controls
are defaults, and a request outranks a default. Production is untouched because no player-facing
lane offers the request — not because a merge order forbids it.

## A bound control is not a promise the endpoint acts on it

A binding is a mechanical fact about what an input is called, and the form offers every control the
active version declares.

`qwen/qwen-image-2512` declares a negative-prompt field and ignores it entirely
([its model page](../image-models/models/qwen-image-2512.md) owns the measurement), so its box
carries a hint saying so rather than being withheld — a withheld control would bury a reviewed
judgment inside a probe record, where the next re-probe would silently undo it.

A dedicated structural input does **not** by itself make a request an edit. A model that generates
from a prompt while taking a required `pose_image` is still generating, and only a model that cannot
generate at all reads its structural image as the thing being edited — which is why such a model can
be run here without a primary reference binding at all.

## Output shape: the model's own by default

Every player-facing image lane asks the render path for Vesper's 3:4 portrait target, picks the
nearest shape the model offers, and centre-crops whatever comes back to reach it. The Generator does
not. A bench that reshaped a model's answer would be reporting Vesper's opinion as the model's, so a
Generator run asks for **no shape at all** by default: no `aspect_ratio` or `size` key is written
into the payload, no provider bucket is chosen for being nearest a target the admin never named, and
the returned image is stored uncropped at whatever size the model produced.

Choosing an **Output shape** switches the run to that member of the version's own declared list,
filtered to the members the shared shape mapper actually resolves back to. It travels as a ratio
through the same shape mapper every lane uses, so the value that reaches the provider is the member
that was picked — and when a version declares several members at one ratio and the mapper would
resolve to a different one, the run refuses rather than substituting it. On a version whose shape
list IS its size list, the shape select replaces the resolution tier outright, because there the two
are one provider input.

One family of model is the exception to "the value that reaches the provider is the member that was
picked": a model whose EDIT operation derives its output shape from the reference rather than from a
requested size (Civitai Qwen Image 2.1, while editing —
[../images/providers/shape.md](../images/providers/shape.md) §An edit sized from its own reference).
There, an Output-shape pick with at least one reference selected sends no `aspect_ratio`/`size` key
at all — the same payload a blank Output shape would send — and is instead applied afterward by
cropping the returned image to the picked ratio locally, exactly like a player-facing lane's own
target ratio. The effective-request summary's `postprocess.cropTarget` names the ratio when this
happens. A create on the same model (no reference selected) is unaffected and still sends the
picked member directly.

The distinction is an explicit policy on the shared render request
(`ImageRenderTarget.aspectRatio`, where `null` means the model's own —
[../images/providers/shape.md](../images/providers/shape.md)), not a Generator fork of the payload
builder. Production lanes are unchanged.

## The effective-request summary

A summary above the Run button shows the operation, selected version, references, shape,
controls, and advanced values from the form. Selecting a captured replay displays the source run's
version. The summary updates as the form changes. The Run button submits the selected request
for server planning and validation.

## Sources: choose an owned image, import from Files, or upload one

`GET /api/admin/self/owned-images` lists the requesting admin's own `ready` images — every kind
except the two system-bookkeeping ones (`identity_face_crop`, `identity_trial_output`) — as ids plus
display metadata; bytes stay behind the authorized image file route.

The shared picker component renders it with a kind filter and cursor paging, and feeds both the
Generator's inputs and the Image Lab's generic roles: fixture extraction sources, the controlled
portrait's optional object reference, and the staged scene's optional location reference.

That same picker offers **Choose from Files** on the Generator/Lab admin benches. It browses the
owner-admin Files tree and offers PNG, JPEG, WebP, and AVIF rasters. Choosing one calls
`POST /api/admin/self/files/import-image`; the server opens the source through Files' safe descriptor
path, enforces the same reference byte/decode limits and upload/storage budgets as a direct upload,
materializes EXIF orientation without cropping/resizing, and saves a separate owner-scoped image
asset. The picker then receives only the new `imageId`. Files paths and preview URLs never enter a
Generator request, Lab experiment, render intent, recipe, adapter, or provider payload. Renaming or
deleting the original Files item therefore cannot invalidate an already-selected or historical
reference.

Every Generator primary-reference row and every dedicated structural slot also offers **Upload
image** beside **Choose image / Change image**. The upload accepts PNG, JPEG, WebP, or AVIF up to 4 MiB of
source file bytes, just like importing from Files. It does not crop or reframe the source; EXIF orientation is
materialized and the canonical storage path encodes the raster as WebP while preserving composition
and dimensions.

A successful upload is immediately selected in the slot that initiated it and closes an open image
picker. A failed upload leaves that slot's previous image unchanged. The stored image is owner-only,
Generator-scoped, and has no character/entity/chat association; because it is an ordinary owned
image id after storage, it can also be picked again on a later run. The run request itself never
contains raw file bytes or a data URL, so direct uploads and Files imports both use exactly the same
input loading, preparation, capacity and provider-routing path as images selected from the picker.
