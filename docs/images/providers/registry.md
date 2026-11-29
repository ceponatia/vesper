# The model registry

The Vesper image catalog joins registered `image_models` rows with source-managed Wiro endpoints. Registered Wiro rows remain visible if Tool Detail becomes unavailable, but cannot run until it is available again. Each entry represents one exact provider endpoint. Per-model API evidence lives in the [model reference](../../image-models/README.md).

## Browse and configure models

The admin [Image models page](../../ui/pages.md) opens to a searchable catalog. The task filter
uses enabled profiles. Enabled models are always listed before disabled models. **Sort by**
orders each group by display name (the default) or by provider, then display name. The list shows the provider, exact endpoint, availability, compatible workflows, and task defaults. Open an endpoint for workflow-specific availability reasons, **Profiles**, and **Version** where supported. The **LoRA Library** is a tab on the same page.

Open **Defaults** after **LoRA Library** to set the existing task defaults for
New Portrait, New Variant, Scene Images, and supported item, location, and chat
image workflows. Explicit picks still take precedence. Image Generator requires
a model selection and pinned Image Lab runs keep their fixed selections.

Reference Views has one shared default and optional overrides for each angle and
wardrobe state. The initial shared choice is **Seedream 5.5 Uncensored Advanced
(Wiro)** for both clothed and unclothed views. **Inherit New Variant** restores the
legacy route without changing the New Variant preference itself. A saved choice
that can no longer run is shown as unavailable; it is not silently replaced.

Use **Add** to choose Replicate, Civitai, or Wiro. **Check model** reads provider
metadata or a non-billing capability check; it does not start a generation.
Review the exact endpoint and revision, enter a display name, and select from the
compatible admin workflows before saving. Production tasks are not enabled by
registration. Replicate accepts a model path or a version-qualified model path;
community models are registered at an exact revision. Civitai lists the hosted
checkpoints Vesper has a binding for, not the whole Civitai marketplace. Wiro
accepts single-image endpoints with a compatible signed input schema and no
version pin; new Wiro entries start in Image Generator. Layerize is not registered
through Add.

Reviewed Seedream 5.5 Wiro endpoints can add a separate **Scene**, **Item art**,
or **Location art** profile from **Profiles**. **Add profile** can appear with
no existing profiles. The task list shows only reviewed workflows whose input
requirements the endpoint can meet, and editing a profile does not convert it
to another task. Add and enable a profile, then choose it in **Defaults** (or
the Scene picker). Enabling a profile does not change the saved default.

In **Version**, refreshing the current Replicate schema reads the registered
endpoint and pin. Comparing the latest published version opens the candidate
review and activation workflow.

## What a row carries

Replicate models disagree with each other in ways no shared mapping can paper over. The
reference input is `image` on one model, `image_input` on another, `images` on a third,
`reference_image` on a fourth — and the three Qwen models all call it `image` while
*disagreeing* on arity. So a row stores `referenceField` + `referenceArity`, `maxReferences`,
`aspectMode` + `supportedAspects`, `outputFormat`, and free-form `extraInput` constants.

Two mechanical capability booleans feed the rest of the system: `canGenerate` (can run from a
bare prompt) and `canEdit` (has a reference input at all). They are **not sufficient picker
gates by themselves**: player-facing choices are task profiles filtered through reviewed
eligibility and legacy surface switches ([profiles.md](profiles.md)), while the admin
[Image Generator](../../image-generator/README.md) is capability-driven directly from the
selected row's active probe.

`updated_at` is a **column with no contract field**: the record crosses to the client as JSON,
so adding a timestamp forces a date-serialization decision no consumer needs until the admin
version card shows "capabilities changed at".

## Admin tool availability

In **Settings → Image Models**, open an endpoint and toggle **Enabled in Image Models**.
The switch applies across the compatible workflows. Existing workflow switches and
profile eligibility still govern which operations each endpoint can perform. A model
may require references, structural controls, an active task profile, or a pinned revision.
Provider connection and schema availability can also exclude it from selection.

The catalog and server admission use the same workflow rules. Task defaults stay on
their existing profile rows. Saved selections retain their original IDs and display an
unavailable choice when it can no longer run. Saved runs keep their exact endpoint
and provider revision. Changing availability submits no render.

### Wiro workflow coverage

An endpoint remains visible when signed Tool Detail is unavailable, but is not
selectable. The table describes eligible workflows if the exact endpoint's
signed schema is ready and the model and required profile are enabled. The
Seedream 5.5 standard and advanced bindings are not interchangeable: standard
takes a resolution tier and up to one reference; advanced takes dimensions and
up to ten references if the signed schema allows them. No row implies a live
quality result, LoRA support, or an immutable revision.

| Exact endpoint after `wiro/` | Generator | Lab portrait comparison | Portrait / Variant | Reference views | Scene | Item / Location | Chat Look / Place |
| --- | --- | --- | --- | --- | --- | --- | --- |
| `bytedance/seedream-5-5` | Yes | Yes | Yes | Clothed | Yes | Yes | Yes |
| `bytedance/seedream-5-5-advanced` | Yes | Yes | Yes | Clothed | Yes | Yes | Yes |
| `bytedance/seedream-5-5-uncensored` | Yes | Yes | Yes | Clothed | Yes | Yes | Yes |
| `bytedance/seedream-5-5-uncensored-advanced` | Yes | Yes | Yes | Clothed and unclothed under the existing policy | Yes | Yes | Yes |
| `bytedance/seedream-v5-lite-uncensored` | Yes | Yes, with a compatible edit schema | Bench only | Bench only | Bench only | Bench only | Bench only |
| `bytedance/seedream-v4-5-uncensored` | Yes | Yes, with a compatible edit schema | Bench only | Bench only | Bench only | Bench only | Bench only |
| `qwen/qwen-image-2-1` | Yes | Yes, with a compatible edit schema | Bench only | Bench only | Bench only | Bench only | Bench only |
| Owner-added Wiro endpoint | Yes, with a compatible single-image schema | Not exposed for newly registered endpoints | Bench only | Bench only | Bench only | Bench only | Bench only |

A Lab comparison is an explicit, unpinned edit using one identity reference.
Portrait starts from text; Variant and reference views use existing reference
selection and capacity rules. Scene Images (including automatic scenes and
selfies) require both a text-only route and a reference edit. Item and location
art start from text and promote one image at a time. They only let Wiro clean
up after the file is saved, readable, and linked to the library entry.
Chat Look uses the accepted portrait and committed look for an identity edit;
Chat Place sends a named place sketch with no references. Both use independently
enabled profiles and publish only to matching current inputs. The scene and
selfie render can proceed without those references.

| Other workflows | Why Wiro is not offered |
| --- | --- |
| Lab portrait and scene baselines | They follow saved production selections, not the explicit comparison. These paths need their own original-input capture and recovery/discard coverage before they can offer Wiro. |
| Lab finishing, pinned trials, and version controls | They require the existing immutable provider revision or a Replicate candidate revision. Wiro does not enter those workflows. |
| Face Repair | A general reference edit is not an approved face-repair method. The lane also requires two input references. |
| Text Repair, Example Transform, and Image Set | No authored Vesper lane uses these task labels. They are not choices in the Wiro Add Profile form. |
| Layerize | Separate multi-output Generator action. It remains feature-gated until the real output and layer-manifest contract is verified. |

If a Wiro task has been submitted and its result is uncertain, Vesper must not
charge for a second render as an automatic fallback. Recovery, where the
workflow offers it, imports the original result. Lab comparisons offer **Recover output** when the original receipt can be
retried; **Delete** can discard a confirmed terminal task. An unacknowledged
submission or interrupted discard stays held rather than assuming the request
never landed.

## Model picker labels

The app's `apps/web/src/contracts/images/image-model-catalog.ts` supplies the short
`description` for each source entry. Edit that field to change the display name.
Registered rows can also carry an owner-edited **Display name** in Settings, which
takes precedence over a seeded description. Rows that only have a raw endpoint
slug get a readable short name until the owner supplies one. The provider is shown separately in
Settings and alongside the name in pickers. Endpoint IDs, profile IDs, and revision
pins remain the keys for saved configuration and run history.

## Capabilities are probed, not typed by hand

`probeReplicateModel` (`packages/image-system/src/server/providers/replicate/probe.ts`, reached through the configured
client) reads the model's published OpenAPI input schema on save and derives all of the above.
`canGenerate` is false exactly when the reference field is in the schema's `required` list —
which is what keeps `qwen/qwen-image-edit-2511` out of the new-portrait picker without anyone
flagging it.

**This is the one place in the image path that fails loudly instead of degrading:** a bad slug
is a rejected save, because a half-known row would move the failure to render time where it
costs a player-visible image instead of a form error.

The one thing the probe cannot derive from a declared bound is `maxReferences` — no model
declares `maxItems` on its array input, the caps are stated in prose — so it is stored per row and
editable on the settings page. Three phrasings are read out of the field description, most
specific first: a range ("List of 1-14 images"), "up to 9 images", and "Maximum 5 images". Each is
tried whole rather than folded into one alternation, because a description stating both a range
and a maximum means two different things and the range is the one describing the input. None of
them is model-specific: a cap phrasing is a property of how a provider writes field descriptions,
not of a slug. An unrecognized phrasing falls to a conservative 3, which an operator corrects on
the settings page — a starting value, never a guarantee.

## Which input is the reference is a priority order

A schema can declare several URI-typed inputs, and they are not interchangeable: a *control*
image (a depth map, a pose skeleton, a mask) looks identical to an identity reference in the
schema. So the probe checks the identity names first (`image`, `image_input`, `images`,
`reference_image`, `face_image`, `input_image`), then anything else URI-typed, and the control
names **last** — the keys of the dedicated-input alias table (`depth_image`, `pose_image`,
`mask`, `mask_image`, `control_image`, `edge_image`, `canny_image`), one list so the two cannot
drift.

`nsfw-api/sdxl-pulid` is why: it declares `depth_image` before `reference_image`, and plain
property order resolved its reference field to the depth input — which would have fed a
character's portrait to a depth converter and rendered a silhouette-shaped stranger, with
nothing in the payload looking wrong. Control names are deprioritized rather than excluded, so a
model whose only image input is a control image still registers as edit-capable.

## Two kinds of capability, and only one is probed

Everything above is read from the schema. The facts that decide whether a model *should* do a
job cannot be: `canEdit` is true for anything with an image input, which lumps
`qwen/qwen-image-edit-2511` (follows an instruction and keeps the face) in with
`stability-ai/stable-diffusion-3.5-large` (strength repainting that hands back a plausible
stranger).

Three **reviewed** columns carry that human judgment:

- `editKind` — `none` · `instruction_edit` · `multi_reference_compose` · `identity_conditioned`
  · `img2img` · `unknown`;
- `identityPreservation` — `strong` · `moderate` · `weak` · `unknown`; and
- `operatorWarning` — free text the admin card edits and the profile pickers show as helper text
  before use.

**A re-probe must never overwrite them**, because no schema can tell you whether a face
survived. `unknown` is the column default and is deliberately **permissive**: an operator-added
experimental row keeps behaving exactly as it does today instead of being locked out by a rating
nobody has written.

`supportedAspects` and `maxReferences` are owner-curated on the same terms once a row exists.
The probe writes both at **create**, but a re-probe and a version activation leave them alone
(`imageModelReprobeFields`), because the stored list can deliberately exclude entries the schema
offers — Wan's 4K size pairs break its edit path, so resurrecting them from the schema would
break every Wan edit. The admin PATCH accepts `supportedAspects` for deliberate updates, and the
version diff labels both fields "owner-curated".

## Probe-owned columns

Two further columns are **probe-owned** — the admin PATCH cannot set either:

- **`probedVersionId`** — the exact version the stored bindings were read from. For a pinned
  `owner/name:version` slug it must equal the pin.
- **`advancedCapabilities`** — optional control bindings (seed, guidance, steps, edit strength,
  output count, thinking mode, fast mode, LoRA…), plus extra image inputs, output arity, and the
  `knownInputFields` allowlist a profile's raw overrides are validated against.

The probe derives the full known-alias binding set — seed, negative prompt, guidance
(`guidance`/`guidance_scale`/`cfg`), steps (`num_inference_steps`), edit strength
(`strength`/`prompt_strength`), output count (`num_outputs`/`max_images`), thinking mode, fast
mode (`go_fast`), sequential/set modes, a tier-like `size` enum as `resolutionTier`, integer
`width`/`height` as custom dimensions, and the two LoRA fields — types, ranges and enum values
included, plus `knownInputFields` as the sorted list of every input property, all written
atomically beside `probedVersionId` at create and re-probe.

**An alias list is a claim that two spellings mean the same quantity**, which is why
`true_cfg_scale` is deliberately not a fourth guidance alias: on a CFG-distilled checkpoint the
embedded `guidance_scale` sits near 1 while real classifier-free guidance runs several times
higher, so one normalized name over both would leave a run record unable to say which knob
moved. A model that publishes it earns its own slot and its own reviewed decision.

The same pass derives **`additionalImageInputs`** — dedicated structural image slots — from a
conservative alias table (`depth_image`→depth, `pose_image`→pose, `mask`/`mask_image`→mask,
`control_image`→control, `edge_image`/`canny_image`→edge): only an alias-named, URI-typed field
that is not the primary reference field becomes a binding, and an unknown URI field is never
classified heuristically — no alias, no entry.

It also records one **`providerInputs`** descriptor per declared input field: type, required,
default, enum values, numeric range, description capped at 500 characters, and a `reserved` flag
marking every field the render path already owns (prompt, primary reference, the aspect key,
`version`, the safety toggle, control-bound, dedicated-input, and `extraInput` fields).
Descriptors are metadata — the [Image Generator](../../image-generator/README.md)'s
advanced-input form renders them — never a second control system.

**The prompt binding's LENGTHS are owner-curated; the probe does not write them.** The derivation
writes no `prompt` member at all, because a JSON schema states that a `prompt` field exists and
what type it is, never how long a prompt the model answers well to — that guidance is published
prose about a model family. So the binding's two lengths are curated data on the row: `maxChars`,
a provider ceiling whose breach is an error and the only limit allowed to compress a mandatory
segment, and `recommendedChars`, the advisory length optional material is trimmed toward.
`recommendedChars` is Vesper's own number: it is set from the family's broader published prompt
guidance and tuned against graded trials, and no provider schema states it.
**A re-probe or a version activation replaces `advancedCapabilities` wholesale and drops them**,
because `imageModelReprobeFields` protects the two owner-curated columns above and not a member
inside a probe-owned record; a row whose budget matters is curated again after a re-pin.

A row probed before any of this holds `{}`, and empty means "send no optional control" — so a
profile's control defaults sit recorded-but-inert until its model's version is probed or pinned,
which is the designed activation path. An absent prompt budget means no fitting: every optional
claim is emitted, in canonical order.

## Version promotion

**Versions are promoted through an explicit candidate flow, never by drift.** Three owner-admin
actions on the model card (`/settings/image-models`):

- **`probe-latest`** probes the bare model path and returns the candidate version, a field-level
  capability diff (owner-curated fields labeled as review-only, with per-entry `controls.*`,
  `additionalImageInputs.*`, and `providerInputs.*` sections), and per-profile findings, without
  mutating anything.
- **`smoke-test`** runs one transient render pinned to the candidate through a chosen profile.
  An edit profile gets a locally generated neutral reference, nothing is persisted, and the
  action is explicitly cost-bearing.
- **`activate-version`** re-probes that exact version — falling back to the bare probe plus a
  latest-id equality check for official models, which expose no per-version endpoint — refuses
  with the blocking findings when an enabled profile would break (an impossible operation, a
  provider override outside the candidate's `knownInputFields`, a LoRA profile losing its
  bindings, or `reviewed_control_unbound`: a REVIEWED model's own reviewed setting that the
  candidate binds nowhere, which blocks rather than warns because the task profile is the only
  thing carrying that correction), and otherwise atomically pins the slug to `owner/name:version`
  and swaps in the candidate's probed capabilities. An ordinary profile's tuned control losing its
  binding stays a warning.

A re-probe of a pinned row probes only its pin and never moves it to latest. Ordinary renders
follow whatever the slug resolves to, so pinning the slug is what pins production.

**Replicate latest and Vesper active are different facts.** An official wrapper may change
underneath a bare slug. Production behavior comes from the model row's active slug or pin and
its stored probe. Version-specific provider API snapshots and drift belong on that model's page
in [../../image-models/models/README.md](../../image-models/models/README.md), not here. Never
debug a historical render from the provider's current playground schema alone.
