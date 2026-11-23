# `@vesper/image-models`

`@vesper/image-models` is Vesper's model-family behavior package: the place where image models are allowed to differ without leaking model-slug checks into the provider-neutral render kernel.

It owns four things:

1. a semantic **feature vocabulary** for what a model family can express;
2. the `defineImageModel` **composer** that turns features and quirks into an adapter;
3. per-family **adapters** for request validation and execution hints; and
4. the **adapter registry** that resolves a registered model slug to the behavior Vesper knows about.

Prompt wording is not among them: how an endpoint is told what to render — including the Qwen family's numbered identity locks — is a prompt-program dialect in `@vesper/image-core` ([prompt programs](../images/prompt-programs.md) §Dialects and transport), and no adapter here touches prompt text.

The package does **not** replace the probed image-model registry. The database/probe remains authoritative for provider wire truth: input field bindings, reference arity and capacity, supported aspects, output controls, active provider version, and other schema-derived facts. `@vesper/image-models` owns behavior; the probed model record owns fields.

Source: [`packages/image-models`](../../packages/image-models/README.md).

## Reading order

| Doc                                                            | What it covers                                                                                    |
| -------------------------------------------------------------- | ------------------------------------------------------------------------------------------------- |
| [Features](features/README.md)                                 | Semantic feature contract, current feature modules, binding rules, and Qwen capability matrix     |
| [Provider model reference](models/README.md)                   | Per-model Replicate/API snapshots, provider drift, reviewed capability, inputs, and payload notes |
| [Image system overview](../images/README.md)                   | Profiles, providers, asset registry, pipelines, identity packs, and the surrounding image system  |
| [Provider probing and registry](../images/providers/README.md) | Provider fields, active versions, probing, profile resolution, and registry truth                 |

## Current package state

The package is private (`@vesper/image-models`, version `0.0.0`) and publishes only its root entrypoint plus `package.json`. Callers import from `@vesper/image-models`, not from `src/*` subpaths.

The **Qwen Image family** (including the Civitai Qwen Image 2.1 lane), the **FLUX.2 klein** bench-onboarding endpoints, the **FLUX.1 Kontext Dev** endpoint, and both **Seedream** endpoints are implemented in the adapter registry. Models without an adapter — including the production Flux checkpoints (`flux-dev`, `flux-2-dev`, `flux-2-pro`, `aisha-ai-official/nsfw-flux-dev`), Wan and SDXL — use the generic path. For those models, `adapterForImageModel(slug)` returns `null`; that is the normal fallback, not an error.

The registry keys adapters by the model's **base slug**, so a reproducibility pin such as `owner/name:version` still receives the behavior registered for `owner/name`. That fallback is for Replicate pins only: a Vesper-owned Civitai or fal identity is registered verbatim, and a `:`-suffixed spelling of one resolves no adapter (`EXACT_ONLY_SLUGS`, `registry.ts`), matching `imageModelProvider`, which already routes such a spelling to Replicate.

### Registered Qwen adapters

| Model                                                         | Role                                                                                    | Composed features                                                                                                      | Family behavior                                                             |
| ------------------------------------------------------------- | --------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------- |
| [`qwen/qwen-image-edit-2511`](models/qwen-image-edit-2511.md) | Instruction editor; fresh-seed default for chat-look references                         | `prompt`, `multiReference`, `aspectRatio`, `seed`, `fastMode`, `lora`, `outputFormat`, `outputQuality`, `safetyToggle` | none — the family's prompt wording is an `@vesper/image-core` dialect       |
| [`qwen/qwen-image-2512`](models/qwen-image-2512.md)           | Text-to-image generator arm; fresh-seed default for portrait, item, location, chat place | `prompt`, `aspectRatio`, `seed`, `guidance`, `fastMode`, `outputFormat`, `outputQuality`, `safetyToggle`               | no edit dialect; no execution hint                                          |
| [`civitai/qwen-image-2.1`](models/civitai-qwen-image-2-1.md)  | Civitai's native Qwen Image 2.1 lane; fresh-seed default for scenes and variants        | `prompt`, `multiReference`, `aspectRatio`, `seed`, `guidance`, `steps`, `negativePrompt`, `lora`                       | none — the `qwen_21_instruction_edit` dialect lives in `@vesper/image-core` |

The role labels above describe immutable fresh-seed data. Runtime task defaults are operator
catalog configuration: enabled profile records select them, and an operator can change them
without changing an adapter or this package.

**Qwen Image 2.1 is a different architecture, not another 20B endpoint.** It is a 7B single-stream DiT sampled with true CFG and a real step count, where the 20B edit/generator pair above takes neither; its negative prompt acts once guidance is engaged, rather than being absent (the editors) or measured inert (2512); it is one unified checkpoint that both generates and edits with up to ten references; and its LoRAs (Civitai `baseModel: "Qwen 2.1"`, AIR ecosystem `qwen21`) are not cross-compatible with the 20B family's (`baseModel: "Qwen"`, AIR ecosystem `qwen`) even though the provider accepts either on this lane — Vesper's own render-time gate is what tells them apart. It composes `civitai` as its provider (`imageModelProvider`), not `replicate`.

Three absences are deliberate:

- **Qwen Image 2512 does not compose `negativePrompt`.** The endpoint declares a negative-prompt field, but Vesper's measured behavior shows that it does not steer output. The package therefore does not advertise the field as a behavioral capability merely because the schema contains it.
- **Qwen Image 2.1 composes no `fastMode`, `outputFormat`, `outputQuality`, or `safetyToggle`.** The lane's accepted-input schema (`ComfyQwen21ImageGenInput`) declares none of those: no accelerated sampling toggle, no caller-selected output format or quality, and no local safety checker the caller can disable.
- **`qwen/qwen-image-2` has no adapter at all.** Replicate's unified Qwen Image 2 endpoint is a registered row, but the package has no family-specific behavior to encode for it, so `adapterForImageModel("qwen/qwen-image-2")` returns `null` and the generic path runs it. The registry keys on the exact base slug, so the shared `qwen/qwen-image-` prefix hands it nothing from the two adapters above; its schema, controls and reviewed ratings are owned by [its model page](models/qwen-image-2.md).

The edit adapter composes `lora`. Composing it states that the endpoint family can load a custom LoRA; the probed model record remains authoritative for whether the version Vesper actually runs exposes the provider bindings. The [2511 provider reference](models/qwen-image-edit-2511.md) owns provider-version capability details.

### Registered FLUX.2 klein adapters

klein ships three DISTINCT endpoint variants per parameter size rather than one schema with optional fields — the captured schemas recorded on each endpoint's model page ([FLUX.2 klein 4B](models/flux-2-klein-4b.md), [4B Base](models/flux-2-klein-4b-base.md), [4B Base LoRA](models/flux-2-klein-4b-base-lora.md)). 4B and 9B are parameter-count twins: for a given variant the schema and composed feature set are identical, so the registry maps both twin slugs to the same variant object (`packages/image-models/src/families/flux/klein.ts`) instead of duplicating the definition.

| Variant   | Twin slugs                                                                                   | Family behavior |
| --------- | -------------------------------------------------------------------------------------------- | --------------- |
| Distilled | `black-forest-labs/flux-2-klein-4b`, `black-forest-labs/flux-2-klein-9b`                     | none            |
| Base      | `black-forest-labs/flux-2-klein-4b-base`, `black-forest-labs/flux-2-klein-9b-base`           | none            |
| Base-LoRA | `black-forest-labs/flux-2-klein-4b-base-lora`, `black-forest-labs/flux-2-klein-9b-base-lora` | none            |

No klein variant composes `negativePrompt`: none of the three captured schemas declares a negative-prompt input. The base-lora variant's `lora` binding is the ARRAY pair shape (`lora_weights`/`lora_scales` as matched singleton lists), the second shape `resolveImageLoraBindingPair` recognizes alongside the Qwen edit endpoints' scalar pair ([Features → LoRA](features/README.md#lora)).

See [Features → FLUX.2 klein composition](features/README.md#flux2-klein-composition) for the full feature matrix and for the rule distinguishing adapter lookup from an enabled database row.

### Registered FLUX.1 Kontext adapter

The **FLUX.1 Kontext Dev** endpoint (`black-forest-labs/flux-kontext-dev`) is registered directly from its captured schema — see [its model page](models/flux-kontext-dev.md) for the full capture. It composes `prompt`, `sourceImage`, `aspectRatio`, `seed`, `guidance`, `steps`, `outputFormat`, `outputQuality`, and `safetyToggle`. Family behavior: none.

`black-forest-labs/flux-kontext-dev-lora`, `black-forest-labs/flux-kontext-pro`, `black-forest-labs/flux-kontext-max`, and the production `flux-dev` checkpoint are different endpoints with their own schemas, and resolve nothing from this adapter.

See [Features → FLUX.1 Kontext composition](features/README.md#flux1-kontext-composition) for the full feature matrix.

### Registered Seedream adapters

The two exact Replicate base slugs resolve through one Seedream family module;
version-pinned rows retain the matching adapter. Both endpoints compose
`prompt`, `multiReference` and `aspectRatio`, with reference capacity and
supported shapes read from the probed model row. [Seedream 4.5](models/seedream-4-5.md)
adds `safetyToggle` and has no output-format input. [Seedream 5 Lite](models/seedream-5-lite.md)
adds `outputFormat` and has no safety toggle. Their distinct size tiers, format
choices, and single-output pins are provider facts in the probed rows, rather
than feature constants. Neither adapter supplies prompt preparation or an
execution hint: dialects own wording, and 5 Lite's measured latency fits the
bench's global budget.

## Features

A feature answers a semantic question such as "can this render carry several references?" or "can the caller select guidance strength?" It does not answer "which provider field carries that value?" The latter belongs to the probed model record.

The package defines thirteen feature constructors:

| Feature id       | Meaning                                              | Documentation                                      |
| ---------------- | ---------------------------------------------------- | -------------------------------------------------- |
| `prompt`         | authored text prompt                                 | [Prompt](features/README.md#prompt)                |
| `multiReference` | several role-bearing reference images                | [References](features/README.md#references)        |
| `sourceImage`    | one required source/edit reference image             | [References](features/README.md#references)        |
| `aspectRatio`    | caller-selected output shape                         | [Aspect ratio](features/README.md#aspect-ratio)    |
| `seed`           | reproducible seeded generation                       | [Controls](features/README.md#generation-controls) |
| `guidance`       | prompt-guidance strength                             | [Controls](features/README.md#generation-controls) |
| `steps`          | caller-selected inference-step count                 | [Controls](features/README.md#generation-controls) |
| `fastMode`       | accelerated sampling the caller may choose or refuse | [Controls](features/README.md#generation-controls) |
| `negativePrompt` | a negative prompt that actually affects output       | [Controls](features/README.md#generation-controls) |
| `lora`           | one external LoRA with a chosen strength             | [LoRA](features/README.md#lora)                    |
| `outputFormat`   | caller-selected output encoding                      | [Output](features/README.md#output)                |
| `outputQuality`  | caller-selected encoding quality                     | [Output](features/README.md#output)                |
| `safetyToggle`   | caller can disable the endpoint's own safety checker | [Safety](features/README.md#safety-toggle)         |

See [features/README.md](features/README.md) for the `ImageFeature` contract, binding rules, and request validation behavior.

## Composer and adapter contract

`defineImageModel({ family, features, quirks })` produces an `ImageModelAdapter` with:

- `family` — the checkpoint/model family name;
- `capabilities` — feature ids in declaration order;
- optional `preparePrompt`;
- optional `validateRequest`; and
- optional `executionHints`.

Features may contribute request validation. Those validations accumulate in declaration order so a caller can see every incompatibility at once.

Quirks own behavioral hooks. A prompt preparer, quirk validator, or execution-hint hook may be claimed by only one quirk in a definition; conflicting claims throw when the definition is evaluated instead of silently overriding one another. Duplicate feature ids likewise throw.

### Prompt preparation must be idempotent

An `ImagePromptPreparer` must satisfy `prepare(prepare(prompt)) === prepare(prompt)`. Planning hashes the prepared prompt, while the send path prepares again. A non-idempotent dialect could make a render disagree with its own compiled fingerprint.

No registered adapter claims a `preparePrompt` hook. Prompt wording — including the Qwen family's numbered identity locks — is compiled by `@vesper/image-core`'s prompt-program dialects, so a prompt reaches the provider exactly as it was compiled and hashed.

## Request validation

`ImageModelRequestFacts` is intentionally small:

- `referenceCount`
- `usesLora`

The validating features are:

- `multiReference`, which refuses a request whose intended reference count exceeds the probed model capacity rather than silently dropping references;
- `sourceImage`, which refuses a request that carries no reference image when the model cannot generate from nothing, and refuses one whose reference count exceeds the probed model capacity; and
- `lora`, which refuses a LoRA request unless both LoRA weights and LoRA scale are bound on the active probed model version.

The application runs adapter request validation in the **Image Generator bench pre-spend path**, where the request facts are final. Production lanes do not run this validator because their `allow_trim` reference policy can legally reduce the pre-plan reference count; validating the untrimmed count would reject renders the planner can make valid.

## Execution hints

Adapters may state provider-neutral timing knowledge:

- `startupBudgetMs`
- `renderBudgetMs`
- `maxStartupRetries`

An absent hint means the caller's lane default governs. Hints are claims about observed endpoint behavior, not default values that every adapter must fill.

No shipped adapter supplies hints. The hook exists for an endpoint whose timing has actually been watched — a queue long enough to abort a prediction before it began earns a startup budget and a startup retry — and an adapter states a field only where a measurement backs it, leaving the rest to the lane.

The web application's Image Generator and Image Lab combine adapter hints with their bench budgets. Production keeps its own execution policy rather than inheriting bench timing.

## Package boundary

`@vesper/image-models` may depend on lower-ranked provider-neutral packages such as `@vesper/image-core` and `@vesper/contracts`. It must not import the web application, Next.js, database code, environment state, character/chat contracts, or its peer provider packages `@vesper/image-replicate` and `@vesper/image-sd`.

```text
                    @vesper/contracts
                           ▲
                   @vesper/image-core
              ▲            ▲            ▲
 @vesper/image-models  @vesper/image-sd  @vesper/image-replicate
              ▲            ▲            ▲
              └────────────┼────────────┘
                     @vesper/web
```

The package is universal runtime code: pure data and pure functions, with no persistence, network access, clock, randomness, Node globals, or browser globals.

## Where the application joins it to rendering

`apps/web/src/server/images/model-adapters.ts` is the application-owned join between this package and the render system. It supplies four integration helpers:

- model-specific prompt preparation to planning and send paths;
- adapter request refusals for the Generator bench;
- render runtime facts including the selected prompt dialect; and
- bench execution policy with model-specific hint overrides.

Keeping the join in one application module prevents planning and sending from resolving different dialects for the same model.

## Adding another family

To add family-specific behavior:

1. reuse the existing semantic features where they describe the family honestly;
2. add a new feature only when the current vocabulary cannot state a real capability;
3. keep provider field names in the probe/model record rather than the feature;
4. use family quirks only for validations or measured execution differences — never for prompt wording, which belongs to `@vesper/image-core`'s dialects;
5. compose endpoint adapters with `defineImageModel`;
6. register base slugs in `src/registry.ts`; and
7. update this documentation and the relevant page under [models/](models/README.md).

A model does not need an adapter merely because it exists. The generic path is correct whenever Vesper has no family-specific behavior to encode.
