# Civitai Qwen Image 2.1

**Slug:** `civitai/qwen-image-2.1`

**Provenance:** hosted checkpoint version `3352534` probed 2026-09-30 with
provider-selected weights. A 2026-11-23 reference-edit preflight accepted
and echoed BF16 file `3239845`. Other preflights on that file returned HTTP 400
with an access denial.

Civitai hosts Qwen Image 2.1 — a 7B single-stream DiT with a Qwen3-VL text
encoder — on its Orchestration v2 comfy lane. One checkpoint generates from a
prompt or edits from one to ten references, and a curated Qwen 2.1 LoRA travels
in the same request as those references. Mature-content permission and payment
currency are explicit request policy.

## Owns / does not own

- **Owns:** this lane's identity, operations, controls and bands, sizing, LoRA
  family rule, pricing, and evidence boundary.
- **Does not own:** the Civitai transport every lane shares — payment policy,
  what-if preflight, polling, output download and diagnostic codes — which
  [civitai-flux-2-klein-4b.md](civitai-flux-2-klein-4b.md) owns; the
  [curated LoRA library](../../images/providers/loras.md);
  [catalog lifecycle](../../images/providers/registry.md); or
  [reference preparation](../../images/providers/transport.md).

## Provider identity

- The workflow's one `imageGen` step sends `engine: "comfy"`,
  `ecosystem: "qwen"`, and `model: "2.1"`. This is not the Qwen-Image 20B
  `sdcpp` lane (`model: "20b"` with a `version`) and not Klein's `flux2`
  engine: it has no `version`, `modelVersion`, `sampleMethod`, `schedule`,
  `enablePromptExpansion`, or control-net field.
- The workflow sends `diffusionModel` with the official BF16 file
  `urn:air:qwen21:diffusionmodel:civitai:2954443@3352534+3239845` on both
  operations. The catalog stores its containing version `3352534` as the
  `probed_version_id` that provenance and LoRA `compatibleVersionIds` name.
  Dispatch requires that stored version.
- The preflight must echo the requested BF16 file before submission. The echo
  establishes request acceptance. Confirmation of executed weights requires
  evidence from the render.
- Owner ruling 2026-10-01: the owner's bench renders on this row stand in for
  the graded comparison. The row is rated `editKind` `multi_reference_compose`
  and `identityPreservation` `strong`, is offered on the variant and scene
  surfaces, and its built-in `variant-standard` and `scene-standard` profiles
  are the `variant` and `scene` task defaults
  ([../../images/providers/profiles.md](../../images/providers/profiles.md)).
  The profiles store the 1K tier and a 900-second budget; a blank sampling
  control sends the recipe in §Generation settings. It has no portrait profile.
- Both profiles compile through the `qwen_21_instruction_edit` prompt dialect
  ([../../images/prompt-programs.md](../../images/prompt-programs.md)), which
  declares no negative channel: the lane refuses a negative prompt at the
  profiles' `cfgScale` of 1.
- The weights are published under the Qwen Research License, which is
  non-commercial without a separate agreement.

## Reference and LoRA contract

- Zero references send `operation: "createImage"`; one to ten send
  `operation: "editImage"` with the `images` list. More than ten are refused
  before a preflight; the provider itself rejects an eleventh.
- References are JPEG data URLs: preparation converts every Civitai reference
  to JPEG
  ([../../images/providers/transport.md §Reference bytes](../../images/providers/transport.md)).
- Owner ruling 2026-09-30: a LoRA comes only from a curated library row that
  lists this slug. There is no raw AIR entry.
- Before any preflight, the transport reads
  `GET https://civitai.com/api/v1/model-versions/{id}` for the selected LoRA
  and requires `model.type` `LORA` and `baseModel` `Qwen 2.1`. It then sends
  `urn:air:qwen21:lora:civitai:<modelId>@<versionId>` with the selected strength
  in the workflow's `loras` map.
- A LoRA of any other family is refused before spend, and the refusal names the
  family the metadata reports. The Qwen-Image 20B family reports `baseModel`
  `Qwen` and uses `urn:air:qwen:lora:…` identifiers.
- **The provider does not enforce the family.** The orchestrator accepted and
  priced a 20B LoRA on this lane, so the metadata gate is the only check that
  keeps a mis-curated row from rendering foreign weights.
- One LoRA per render, strength 0–4, inside the library row's curated band.
- Production intimate work — a `bare` reference view, an `nsfw_test` variant
  and an intimate staged chat scene — renders on this model's own resolved
  profile with no LoRA (owner ruling 2026-10-01). The model is listed
  `optional` in the intimate-route policy
  ([../../images/providers/loras.md](../../images/providers/loras.md)), so
  `qwen/qwen-image-edit-2511` is never paired in, and the prompt dialect states
  a fully bare subject's nudity explicitly. A curated 2.1 anatomy LoRA rides
  once its library row is named in that policy, which waits until Civitai
  enables generation for it; it then reaches the workflow through the same
  library row, strength and Qwen 2.1 family gate as a Generator run.

## Generation settings

The Generator labels each control with the provider field it writes (owner
ruling 2026-09-30). A blank control sends the official Qwen Image 2.1 recipe
(owner ruling 2026-09-30): the diffusers `QwenImage21Pipeline` samples 40 steps
at a true CFG of 1 with flow-matching Euler, which is Comfy's `euler` on the
`simple` scheduler. The provider's own step default is 25, so Vesper resolves a
blank control itself rather than deferring to it.

| Control              | Provider field                   | Blank sends | Band                 |
| -------------------- | -------------------------------- | ----------- | -------------------- |
| `guidance`           | `cfgScale`                       | 1           | 0–30                 |
| `steps`              | `steps`                          | 40          | 1–60                 |
| Advanced `sampler`   | `sampler`                        | `euler`     | Comfy's 31 samplers  |
| Advanced `scheduler` | `scheduler`                      | `simple`    | Comfy's 7 schedulers |
| `resolution` tier    | `width`/`height` or `resolution` | `1K`        | `1K`, `2K`           |
| `negativePrompt`     | `negativePrompt`                 | unset       | ≤ 2,000 characters   |
| `seed`               | `seed`                           | unset       | safe integer         |

- A value outside its band, a sampler or scheduler outside Comfy's enums, and
  any other control key are refused, never clamped or dropped.
- `steps` stops at 60 although the provider accepts 150: cost is linear in
  steps, and 60 leaves headroom above the official 40.
- **A negative prompt is refused at `cfgScale` 1 or below.** Qwen Image 2.1
  applies it only under true CFG — the official pipeline ignores
  `negative_prompt` unless the scale exceeds 1 — so the pair would bill for a
  setting that does nothing. The refusal names the fix.
- The 2,000-character negative-prompt ceiling is Vesper's shared control
  contract; the provider accepts 10,000. The prompt is limited to 10,000
  characters.
- Each request asks for one image (`quantity: 1`) encoded as JPEG
  (`outputFormat: "jpeg"`). Neither is a control.

### Sizing

A create sends explicit `width` and `height` for the aspect and tier, each a
multiple of 32, at most 2048, and exactly the advertised ratio — the catalog
offers these as exact ratios, so the render path plans no crop for them and a
near-miss size would be recorded as a ratio the image does not have:

| Aspect | 1K        | 2K        |
| ------ | --------- | --------- |
| `1:1`  | 1024×1024 | 2048×2048 |
| `4:3`  | 1024×768  | 2048×1536 |
| `3:4`  | 768×1024  | 1536×2048 |
| `3:2`  | 1152×768  | 1920×1280 |
| `2:3`  | 768×1152  | 1280×1920 |
| `16:9` | 1024×576  | 2048×1152 |
| `9:16` | 576×1024  | 1152×2048 |

- An edit sends the tier as `resolution` — an output pixel budget of 1024 (1K)
  or 2048 (2K) — and no size: the provider derives an edit's `width` and
  `height` from the reference and ignores an explicit pair, so the output keeps
  the reference's aspect.
- An edit sends no shape, whichever caller asked for one: shape negotiation
  writes no aspect on an edit for this model, and the render path crops the
  returned image locally to the caller's target ratio
  ([../../images/providers/shape.md](../../images/providers/shape.md)). The
  production lanes' 3:4 target and an Image Generator operator's chosen shape
  are both applied this way. The lane's workflow builder still refuses an
  aspect that reaches it with references, as transport defense in depth.
- The checkpoint's native non-square 2K sizes exceed Civitai's 2048 cap; the 2K
  column is the largest exact-ratio fit of each ratio on a 64-pixel grid inside
  the cap.
- The 2048 cap bounds create inputs, not edit outputs: an edit at the 2K tier
  from an 832×1216 reference was echoed at 1696×2464 at the provenance probe,
  priced at the same four-megapixel factor as a 2048×2048 create.

## Cost

Yellow Buzz = base × pixels × (steps ÷ 25) × cfg × images × quantity, where the
base is 8 to create and 10 to edit, pixels is the output area ÷ 1024², the cfg
factor is 2 whenever `cfgScale` exceeds 1, and the images factor is 1, 1.68 and
5.32 for one, three and ten references. The provenance probe priced:

- create at 1024×1024: 8 at 25 steps, 13 at 40, and 26 at 40 steps with
  `cfgScale` 2.5; 52 at 2048×2048 and 40 steps;
- edit with one reference at 40 steps: 4 at `resolution` 512, 16 at 1024, and
  77 at 2048; three references at 1024 cost 27.

## Mature-content and payment policy

The what-if preflight and the paid submit both carry the fixed Civitai workflow
policy — `allowMatureContent: true`, `currencies: ["yellow"]`,
`upgradeMode: "manual"` — owned by
[civitai-flux-2-klein-4b.md §Mature-content and payment policy](civitai-flux-2-klein-4b.md).
Every preflight at the provenance probe settled `accountType: "yellow"` with
`insufficientBuzz: false`.

## Execution and diagnostics

- The shared transport rules — zero-Buzz preflight before every paid submit,
  distinct external ids, polling, blob download, redaction, and retry
  dispositions — are in
  [civitai-flux-2-klein-4b.md §Execution and diagnostics](civitai-flux-2-klein-4b.md).
  The Image Generator plans every Civitai lane at the 900-second queue-time
  ceiling that page explains.
- The preflight echo must return, field by field, `engine`, `ecosystem`,
  `model`, `diffusionModel`, `operation`, the `prompt` verbatim, `quantity`, `cfgScale`, `steps`,
  `sampler`, `scheduler`, and `outputFormat`, plus `width` and `height` on a
  create or `resolution` on an edit. It must also return the seed when one was set, the negative prompt by
  presence and value, the same number of `images`, and the `loras` map key for
  key with each strength. Any difference refuses before the paid submit, which
  is how one request is shown to carry both the LoRA and the references.
- A model version Civitai has not enabled for generation — `canGenerate: false`
  on `GET https://civitai.com/api/v1/model-versions/mini/{id}` — fails the
  preflight with HTTP 400. Vesper reports `civitai_http_400` with
  `reason=resource_not_enabled`, retains none of the provider's sentence, and
  submits nothing. One free what-if or the `canGenerate` flag rechecks it.
- **Coverage at the provenance probe:** Civitai had enabled generation for none
  of 80 sampled Qwen 2.1 LoRAs (newest, highest-rated and most-downloaded,
  mature included) and for no community 2.1 checkpoint pin. Civitai refused each
  as generation-disabled.

## Evidence boundary

The [provider OpenAPI](https://orchestration.civitai.com/openapi/v2-consumers.json)
(`ComfyQwen21ImageGenInput` and its create and edit variants, `ComfySampler`,
`ComfyScheduler`), the
[workflow payment rules](https://github.com/civitai/civitai-developer-docs/blob/main/orchestration/guide/submitting-work.md),
the [model card](https://huggingface.co/Qwen/Qwen-Image-2.1), and zero-Buzz
what-if preflights establish the fields above, their echo, pricing, and yellow
settlement. A what-if renders nothing. The owner's paid Image Generator renders
on 2026-10-01 — prompt creates and reference edits, nudity without a LoRA
included — established output quality and identity preservation by inspection,
ranking the lane above every other bound model except Seedream 4.5, which it
rivals. Those renders used provider-selected weights. Output quality and
reference behavior for the explicit BF16 selection require paid render evidence.
The combined curated-LoRA and reference result also requires a generation-enabled
Qwen 2.1 LoRA.
