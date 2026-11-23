# Provider model reference

This subfolder owns Vesper's per-model provider/API reference. The parent [image-models documentation](../README.md) owns package behavior, feature semantics, and registered family adapters.

Per-model reference for every Replicate image model Vesper can run. One file per
model, recording the API attributes the render path depends on: what the model's
reference-image input is called, whether it takes one image or a list, how many,
how to get a 3:4 output out of it, and what it returns.

These files describe **the provider's API**, not Vesper's configuration. Which
models are actually offered, and on which surfaces, is data in the `image_models`
table and is managed from the admin page at `/settings/image-models`.
Adding a model to the app does not require adding a file here, but doing so is
the difference between a model we understand and one we merely call.

> **Version note:** [providers/](../../images/providers/README.md) owns how Vesper probes,
> pins, and activates provider versions. Each per-model page owns that model's
> external API snapshot and any known provider drift. Do not infer an active
> row's controls from Replicate's current playground alone.

## The provenance line

Every page in this folder carries **exactly one dated line**, in the header block under the slug:

```text
**Provenance:** probed <YYYY-MM-DD> against pinned version `<version id>`.
```

That pairing is the whole claim: everything the page records below it — the schema, the field
names, the caps, the measured behavior — was read from that exact provider version on that date.
A date without a version says nothing reproducible, and a version without a date cannot be aged,
so the two only ever appear together.

**No other date appears on a catalog page**, with one exception: a dated `Owner ruling
<YYYY-MM-DD>: …` line, which records a decision rather than a measurement. A re-probe **replaces**
the provenance line rather than adding a second one, and a recheck that changed nothing leaves no
trace — if a recheck established a fact, that fact is stated in prose.

The header block is otherwise `**Slug:**`, an optional `**Registered as:**` for a
version-pinned row, and an optional `**Quality ruling:**` naming the reviewed posture in words.

## Why these files exist

Replicate's schemas disagree with each other in ways that cannot be papered
over with one shared mapping:

- The reference input is called `image` on most models, `image_input` on two,
  `images` on another, `reference_image` on two more, and `input_image` on one.
- On some models that field is a single URI; on others it is an array.
- **A URI-typed input is not necessarily a reference.** One model declares a
  ControlNet `depth_image` *before* its `reference_image`, so "the first image
  input" is the wrong answer. The probe's reference-field priority order and the
  reasoning behind it are owned by
  [providers/registry.md](../../images/providers/registry.md).
- Some models expose `aspect_ratio` and offer `3:4`. One offers `aspect_ratio`
  without `3:4`. One has no `aspect_ratio` at all and is driven by `size`. Six
  have no aspect input whatsoever and are sized by `width`/`height` integers;
  the three of those six that are in the reviewed set carry reviewed dimensions
  from the reviewed policy
  (`packages/image-core/src/models/reviewed-profile-controls.ts`), and every render is cropped to shape
  after download regardless.
- Output is an array of URIs on most models, including all three FLUX.2 klein 4B
  endpoints, and a bare URI string on four of them.
- One model watermarks by default (`apply_watermark`), which the probe pins off.
- **Community models can only be run by version id.** The bare-slug endpoint is
  official-models-only, so a community model's registry row is auto-pinned to
  `owner/name:version` when it is added — and a seeded community row is written
  pinned for the same reason. That is why the community models below carry a
  version in their stored slug and the official ones do not.
- **No model declares `maxItems` on its array reference input.** Reference caps
  are stated in prose in the field description ("List of 1-14 images", "up to 9
  images", "Maximum 5 images"), so they are recorded here and stored per row —
  they cannot be read from a declared schema bound.
- **Two models reject Replicate's own uploaded-file URLs.** Wan 2.7 and Qwen
  Image 2 read the file extension off what they are handed, and an upload
  arrives without one, so their references must be inlined as `data:` URIs
  (`reference_transport` on the row). It is a per-wrapper quirk and not a family
  trait — the other Qwen endpoints on Replicate take uploads fine. Nothing in a
  schema reveals this; it is learned by running the model.

## The models

Each entry gives the slug, the mechanical capability, the reference cap, and then
the two reviewed ratings (edit kind · identity preservation). "Generate" means the
model can run with no reference image; "edit" means it has a reference input at
all. Neither promises identity preservation — that is the rating beside it
(§Reviewed capability).

The seeded models carry reviewed ratings. The four listed under "Documented but
not seeded" are reference docs for models Vesper *can* run but does not ship a
row for: an admin adds them from `/settings/image-models`, and they stay unrated
until someone has looked at their output. The `image_models` table, not this
list, is the runtime source of truth for which rows exist.

- [Qwen Image 2512](qwen-image-2512.md) — `qwen/qwen-image-2512`. Generate yes,
  edit yes, 1 reference. `img2img` · `weak`. Vesper's new-portrait default.
- [Qwen Image Edit 2511](qwen-image-edit-2511.md) — `qwen/qwen-image-edit-2511`.
  Generate **no**, edit yes, 3 references. `instruction_edit` · `strong`. Vesper's
  chat-look default. Its page owns version-specific optional controls.
- [Seedream 4.5](seedream-4-5.md) — `bytedance/seedream-4.5`. Generate yes, edit
  yes, 14 references. `multi_reference_compose` · `moderate`.
- [Seedream 5 Lite](seedream-5-lite.md) — `bytedance/seedream-5-lite`. Generate
  yes, edit yes, 14 references. `multi_reference_compose` · `strong`.
- [Stable Diffusion 3.5 Large](stable-diffusion-3-5-large.md) —
  `stability-ai/stable-diffusion-3.5-large`. Generate yes, edit yes, 1 reference.
  `img2img` · `weak`. Portrait studio only.
- [Wan 2.7 Image Pro](wan-2-7-image-pro.md) — `wan-video/wan-2.7-image-pro`.
  Generate yes, edit yes, 9 references. `multi_reference_compose` · `unknown`,
  plus an operator warning — its upstream moderation cannot be disabled.
- [NSFW FLUX Dev](nsfw-flux-dev.md) — `aisha-ai-official/nsfw-flux-dev`. Generate
  yes, edit **no**, no references. `none` · `unknown`. Portrait studio only.
- [LikeReality Pony v1](likereality-pony-v1.md) —
  `aisha-ai-official/likereality-pony-v1`. Generate yes, edit **no**, no
  references. `none` · `unknown`. Portrait studio only.
- [SDXL PuLID](sdxl-pulid.md) — `nsfw-api/sdxl-pulid`. Generate yes, edit yes,
  1 reference. `unknown` · `unknown`, plus an operator warning — an untried
  identity adapter with 283 lifetime runs. Variant and scene only.
- [Pruna P-Image](p-image.md) — `prunaai/p-image`. Generate yes, edit **no**, no
  references. `none` · `unknown`. Portrait studio only; the speed baseline.
- [Qwen Image 2](qwen-image-2.md) — `qwen/qwen-image-2`. Generate yes, edit yes,
  1 reference. `unknown` · `unknown`, plus an operator warning — untried, with no
  declared safety switch and prompt expansion on by default. On no player surface:
  the admin Image Generator reaches it and nothing else does.
- [FLUX.2 klein 4B](flux-2-klein-4b.md) — `black-forest-labs/flux-2-klein-4b`.
  Generate yes, edit yes, 5 references. `unknown` · `unknown`, plus an operator
  warning — untried, one-megapixel default output, and accelerated sampling pinned
  on against the provider's default. The guidance-distilled endpoint: no guidance
  input at all. On no player surface: the admin Image Generator reaches it and
  nothing else does.
- [FLUX.2 klein 4B Base](flux-2-klein-4b-base.md) —
  `black-forest-labs/flux-2-klein-4b-base`. Generate yes, edit yes, 5 references.
  `unknown` · `unknown`, plus an operator warning — same caveats, and it is the one
  klein 4B endpoint declaring `guidance` (1–10). On no player surface.
- [FLUX.2 klein 4B Base LoRA](flux-2-klein-4b-base-lora.md) —
  `black-forest-labs/flux-2-klein-4b-base-lora`. Generate yes, edit yes, 5
  references. `unknown` · `unknown`, plus an operator warning — same caveats, and
  no curated LoRA has been run against it. The only klein 4B endpoint taking
  runtime LoRA weights, as a PAIR OF LISTS (`lora_weights`/`lora_scales`) rather
  than the two scalar fields every other LoRA-bound row declares. On no player
  surface.
- [Civitai FLUX.2 Klein 4B](civitai-flux-2-klein-4b.md) — `civitai/flux-2-klein-4b`.
  Civitai's `4b` variant supports generation, editing with up to two references,
  and a curated LoRA together. Mature permission and yellow payment are explicit.
  The variant selector is not an immutable checkpoint revision. Admin bench only.
- [Civitai Qwen Image 2.1](civitai-qwen-image-2-1.md) — `civitai/qwen-image-2.1`.
  Civitai's comfy lane generates, edits with up to ten references, and carries a
  curated LoRA beside them; a LoRA whose Civitai `baseModel` is not `Qwen 2.1` is
  refused before spend. Mature permission and yellow payment are explicit.
  Controls carry their wire names. Admin bench only.
- [FLUX.1 Kontext Dev](flux-kontext-dev.md) — `black-forest-labs/flux-kontext-dev`.
  Generate **no**, edit yes, 1 reference. `unknown` · `unknown`, plus an operator
  warning — untried, edit-only, and published under a non-commercial weights
  licence whose hosted-use term is Replicate's rather than Black Forest Labs'. The
  open-weight Kontext: its single reference is required, so every render is an
  edit. On no player surface: the admin Image Generator reaches it and nothing
  else does.

The 9B klein siblings are published under a non-commercial licence and Vesper
registers no row and carries no page for them.

Of the four adult/identity additions above — NSFW FLUX Dev, LikeReality Pony v1,
SDXL PuLID and Pruna P-Image — only SDXL PuLID takes a reference image, which is
why it is the only one on the variant and scene surfaces; the other three cannot
hold a character's face across a render at all.

Documented but not seeded — no row, and therefore no reviewed rating:

- [FLUX.1 dev](flux-dev.md) — `black-forest-labs/flux-dev`. Generate yes, edit yes
  (img2img), 1 reference.
- [Juggernaut XL v9](juggernaut-xl-v9.md) — `lucataco/juggernaut-xl-v9`. Generate
  yes, edit **no**, no references.
- [Pony Realism v2.3](pony-realism-v2-3.md) — `nsfw-api/pony-realism-v2.3`.
  Generate **no**, edit yes, 1 reference.
- [RealVis Hyper LoRA](realvis-hyper-lora.md) — `nsfw-api/realvis-hyper-lora`.
  Generate **no**, edit yes, 1 reference.

The last three are community models, so a row for them is stored under a pinned
`owner/name:version` slug — the bare-slug endpoint is official-models-only.

**These four are outside the reviewed set**, and that is a stronger statement
than "unrated". An admin can add any of them, and what runs is then the
wrapper's own configuration: no reviewed dimensions, no cleared negative
default, no sampler correction, and no seeded task-profile controls. The
per-model pages below record what each wrapper defaults to and what its creator
recommends, so an admin adding one knows what they are getting — but nothing in
Vesper corrects it on their behalf. The reviewed set is the two Qwen rows the
production lanes run — [Qwen Image 2512](qwen-image-2512.md) and [Qwen Image Edit
2511](qwen-image-edit-2511.md) — plus the seeded adult/identity additions. Sharing
the family name does not join it: [Qwen Image 2](qwen-image-2.md) and the three
FLUX.2 klein 4B rows are seeded and carry neither a reviewed correction nor a
profile.

## Moderation, by hosting model

Which models will refuse a render is not a property of the prompt — it follows
from how Replicate runs them:

- **Open weights on Replicate's GPUs** — the NSFW classifier is a component in
  the cog wrapper and `disable_safety_checker` removes it. Qwen Image 2512, Qwen
  Image Edit 2511, FLUX dev, Juggernaut XL v9 and Pruna P-Image work this way;
  the `nsfw-api` pipelines and the two `aisha-ai-official` fine-tunes ship with no checker at
  all, which is why their rows carry no safety key — the probe only pins inputs
  a schema actually declares.
- **Vendor-API proxies** — moderation runs on the vendor's servers before
  Replicate sees a result, so no input can reach it. Wan 2.7 and Seedream 5 Lite
  refuse this way (`ContentModerationError`, and Wan's `Async prediction failed`
  prefix is the giveaway of a proxied call). Seedream 4.5 is the exception that
  proves the rule: BytePlus exposes a relaxation, so it takes the flag.

A row can sit in neither group. [Qwen Image 2](qwen-image-2.md) declares no safety
input, which is equally consistent with a wrapper that ships no checker and with a
proxied vendor call, and no render here has settled it. Its page records which
reading its control set suggests, and why a suggestion is not evidence.

The flag only removes the classifier. What a model was *trained* to draw is a
separate ceiling, and the reason the SDXL-lineage fine-tunes here behave
differently from FLUX and Qwen at identical settings.

Wan 2.7's `operator_warning` names this for the one model where it bites hardest.
The rating vocabulary is deliberately silent about moderation: a model that
refuses is not a model that renders a stranger, and conflating the two would take
Wan out of service for a reason that has nothing to do with identity.

## Reviewed capability

Two facts on each row are **not** probed, because no schema states them:
`edit_kind` (what "editing" actually does — `instruction_edit`,
`multi_reference_compose`, `identity_conditioned`, `img2img`, `none`, or
`unknown`) and
`identity_preservation` (`strong` / `moderate` / `weak` / `unknown`, how well a
face survives). A third, `operator_warning`, is free text bound for the admin card
and the pickers. These are human ratings from looking at output; **a re-probe must
never overwrite them**, and `unknown` is permissive so an unreviewed row keeps
working as it does today. Each file records its model's ratings and the reasoning.

The identity-critical tasks (`variant`, `scene`, `chat_look`) **actively enforce
these ratings during profile offering/resolution**. A model rated `weak` or with
`edit_kind: img2img` is ineligible for those tasks, so a stale stored selection
falls through the profile-resolution chain instead of rendering a stranger.
`imageProfileOffered` composes this structural eligibility with the profile's
enabled flag and the remaining legacy surface toggle. The database profile rows,
not the prose here, are the runtime source of truth
([providers/README.md](../../images/providers/README.md)).

`probed_version_id` — the version the stored bindings came from, and the version named in each
file's provenance line — is written on rows added through the admin page, on every seeded row
whose slug names a version, and on the seeded bare-slug rows a migration pins explicitly: Pruna
P-Image, both Seedream rows, Qwen Image 2, the three FLUX.2 klein 4B rows, and FLUX.1 Kontext
Dev. Four rows are seeded without one — Qwen Image 2512, Qwen Image Edit 2511, Stable Diffusion
3.5 Large and Wan 2.7 Image Pro — because they predate the column; a re-probe or a version
activation from the admin page writes it.
`advanced_capabilities` is probe-owned and
holds optional control bindings plus provider-input descriptors; a row created
before a capability derivation existed gains those fields on re-probe or version
activation. Do not infer the active row's capability from the current Replicate
playground alone.

## Seeded profiles

Beneath each model sit `image_model_profiles` rows — "how to use this model for
one job" (task, operation, prompt strategy, reference policy, control defaults,
timeout). There are built-in profiles reproducing the production lanes plus
curated alternatives, and **every production render resolves one**
([profiles.md](../../images/providers/profiles.md) §Every render resolves a
profile, and every picker lists profiles). A model offered on a surface with no
eligible profile for that task is passed over for the task default. Profiles are
ordinary deletable rows; the database, not these files, is the runtime source of
truth.

The admin-only **Image Generator is intentionally different**: it is a freeform
bench over the active model registry rather than a player task-profile picker. It derives its
controls from the selected row's currently probed capability record and pins the
chosen provider version for the run. A model being absent from ordinary player
pickers therefore does **not** mean the Image Generator cannot run it.

## Keeping these current

Replicate does not version this metadata: a model's `latest_version` can change
its input schema underneath a fixed slug. Each file's provenance line records the version id it
was read from and the date it was read. When a render starts failing on a payload that used to
work — or Replicate documents a new capability — re-probe before debugging or
redesigning Vesper:

```bash
curl -s -H "Authorization: Bearer $REPLICATE_API_TOKEN" https://api.replicate.com/v1/models/qwen/qwen-image-edit-2511 | jq '.latest_version.id, .latest_version.openapi_schema.components.schemas.Input'
```

The admin page's probe-latest flow does the same discovery without mutating the
active row. Smoke-test the candidate, then activate it explicitly. A per-model page records both
the active probed snapshot — through its provenance line — and any known newer provider schema
when those differ.
