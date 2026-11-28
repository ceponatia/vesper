# Providers

The selectable image-model catalog is **DATA in `image_models`**, while the row's endpoint identity determines which provider transport executes it.

- **Replicate** remains the default backend for the existing catalog, including Qwen Image 2, Qwen 2511/2512, Seedream, Wan, SDXL and the LoRA/preprocessor paths.
- **Civitai** owns the admin-only `civitai/flux-2-klein-4b` lane — its
  [model contract](../../image-models/models/civitai-flux-2-klein-4b.md) defines
  the version-specific legacy and native v2 dispatch, including native
  reference-plus-LoRA inputs and explicit mature-content/payment settings — and
  the `civitai/qwen-image-2.1` lane, whose
  [model contract](../../image-models/models/civitai-qwen-image-2-1.md) covers
  the `variant` and `scene` task defaults.
- **Wiro** offers signed single-image models for Image Generator and explicit,
  unpinned Lab portrait comparisons. Reviewed Seedream 5.5 endpoints also
  cover Portrait Studio, eligible reference views, Scene Images, and library
  item and location images. See the [exact workflow coverage](registry.md#wiro-workflow-coverage).
- Venice remains removed — no `VENICE_*` env, `server/ai/venice.ts`, or `venice_*` provider ids.

The model list is managed from the admin-only `/settings/image-models` page. Provider routing is below the render-intent seam, so Character Studio, scene rendering and the Admin Image Generator resolve profiles/models the same way regardless of which transport ultimately runs them.

The retired [Fal Qwen Image 3 rows](../../image-models/models/qwen-image-3.md) stay in
storage for provenance. The active registry excludes the rows and their profiles from
player and admin selection, and image dispatch refuses those endpoints.

## Owns / does not own

- **Owns:** the model row and its provider contract, task profiles and how a render resolves one, the curated LoRA library, render intent/reference planning, shape negotiation, provider dispatch, transport behavior, and send strictness.
- **Does not own:** what each model measured at a reviewed provider contract — that is [../../image-models/models/README.md](../../image-models/models/README.md) — nor what any lane puts in its prompt, which is [../pipelines/README.md](../pipelines/README.md).

## Runtime credentials

- `REPLICATE_API_TOKEN` configures Replicate-backed image rows.
- `CIVITAI_API_TOKEN` authenticates Civitai workflow calls and protected LoRA retrieval.
- `WIRO_API_KEY` and `WIRO_SECRET` configure Wiro signature authentication.

Each selected provider requires its own configured credential.

## Reading order

| Doc                                    | What it covers                                                                 |
| -------------------------------------- | ------------------------------------------------------------------------------ |
| [registry.md](registry.md)             | The model row, what is probed/reviewed, and provider/version provenance        |
| [profiles.md](profiles.md)             | Task profiles, the seeded set, selection, defaults, and eligibility         |
| [loras.md](loras.md)                   | The curated LoRA library and identity-LoRA training bindings                   |
| [render-intents.md](render-intents.md) | Describing a render as an intent: reference planning, control routing, seeds   |
| [shape.md](shape.md)                   | Per-render aspect negotiation, resolution tiers, and cropping                  |
| [transport.md](transport.md)           | Replicate transport details and the provider-neutral render boundary           |
