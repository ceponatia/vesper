# Advanced Image Lab

The Advanced Image Lab is Vesper's admin-only image experimentation bench at `/settings/image-lab`, reached from the account dropdown in the global header ([ui/pages.md](../ui/pages.md)). It exists to answer narrow image-model questions with a durable record of what was requested, what was actually sent, which model/version ran, what image came back, and—where the experiment has a defined question—a human verdict.

The lab is deliberately separate from player-facing image generation. Some experiment kinds reproduce a production-shaped request, while others bypass production policy to test a specific capability. Those are different kinds because evidence is only useful when the record says which question was being asked.

> **Boundary:** the lab is not a general model playground, by design. Raw prompt-and-model runs belong to the separate admin [Image Generator](../image-generator/README.md), which shares the registry/capability/render stack but none of the lab's evidence rules — and neither surface imports the other. The lab's own constraints are stated in [Constraints](#constraints) below.

## Table of contents

### Experiment types

| Experiment                                    | What it answers                                                                                                        |
| --------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------- |
| [Control probe](control-probe.md)             | Does a pinned model obey one reviewed pose, depth, or edge fixture at all?                                             |
| [Baseline portrait](baseline-portrait.md)     | What does the production portrait/variant lane do with this instruction and character?                                 |
| [Baseline scene](baseline-scene.md)           | What does the production scene lane do with this instruction and conversation?                                         |
| [Controlled portrait](controlled-portrait.md) | Does a structural control still hold in a production-shaped portrait recipe?                                           |
| [Controlled scene](controlled-scene.md)       | Does a structural control still hold in a production-shaped scene recipe?                                              |
| [Two-character scene](two-character-scene.md) | Can the model keep two named identities distinct, optionally under a structural control?                               |
| [Finishing pass](finishing-pass.md)           | Can identity be improved without changing the rest of an existing lab render?                                          |
| [Staged scene](staged-scene.md)               | Can a selected intimate staging be depicted under the same staging wording and subject description used by production? |

### Control fixtures

| Fixture                           | How it is produced                                            | What it represents   |
| --------------------------------- | ------------------------------------------------------------- | -------------------- |
| [Pose fixture](pose-fixture.md)   | Pinned OpenPose preprocessor or hand-authored upload          | Body/joint layout    |
| [Depth fixture](depth-fixture.md) | Pinned Depth Anything v2 preprocessor or hand-authored upload | Relative scene depth |
| [Edge fixture](edge-fixture.md)   | Local Sharp/Sobel pass or hand-authored upload                | Strong image edges   |

See [Generating and reviewing control fixtures](generating-control-fixtures.md) for the complete fixture workflow.

## How an experiment moves through the lab

1. An admin creates an experiment. The request records its kind, subject pointers, prompt/instruction, ordered inputs, selected model slug where applicable, and settings.
2. A background job starts the kind-specific runner.
3. The runner re-validates the stored row. Lab evidence is refused before provider spend when required inputs, fixture provenance, subject bindings, capacity, or an exact model version cannot be established.
4. The runner records the exact prompt and, for pinned kinds, the requested provider version before rendering.
   Profiled experiments record the prompt and reference outcome from the same prepared image-system plan
   they dispatch. The prepared plan carries any resolved seed and the bench execution budget.
5. The result is saved as a hidden `lab_output` image and the experiment settles `succeeded` or `failed`.
6. Experiment kinds with a defined visual question can receive a verdict and required note. Baselines intentionally have no verdict vocabulary.

The create form (`apps/web/src/components/settings/image-lab-experiment-form.tsx`) owns selection state, data hooks, render-time resets, and submission. The experiment-family fields under `image-lab-form/` receive controlled values and reuse the Lab pickers; `image-lab-form/request.ts` translates those values into ordered inputs, readiness, prompt previews, and the existing create request. The package contract remains the validation authority, and prompt previews use the same compiler helpers as the runners.

Generic owner-image pickers in the Lab — including fixture extraction sources, optional object references, and staged-location references — also offer **Choose from Files**. A Files choice is not stored in the experiment as a path or URL. `POST /api/admin/self/files/import-image` first copies the selected PNG/JPEG/WebP/AVIF into the ordinary owner image registry, preserving composition and recording Files provenance; the Lab receives only the resulting `imageId`. The original Files entry can then be renamed or deleted without changing the experiment or its historical inputs.

All experiment kinds dispatch through `apps/web/src/server/images/image-lab-run.ts`. Shared contracts live in `packages/image-system/src/core/lab/image-lab.ts`; controlled recipe profiles live in `packages/image-system/src/core/lab/image-lab-recipes.ts`.

## Model/version behavior at a glance

Models must be enabled for Image Lab. See [admin tool availability](../images/providers/registry.md#admin-tool-availability).

For the model-selecting kinds the create form uses a registry-backed Model picker. `Default` keeps the experiment kind's normal model choice, registered pinnable rows can be selected directly, and `Other` accepts an alternate provider-path spelling. The picker offers endpoints compatible with the experiment. Settings shows the reason an endpoint is unavailable.

The Model slot does **not** mean the same thing for every experiment kind:

- `control_probe`, controlled experiments, `two_character_scene`, `finishing_pass`, and `staged_scene` resolve the selected/default registered model and require an exact provider version before spending.
- The portrait baseline's **Production baseline** choice uses the active variant profile. An explicit [portrait comparison](baseline-portrait.md#portrait-comparison) uses the selected endpoint with one accepted reference.
- The scene baseline uses the conversation's production scene profile.
- Production baselines do not pin a provider version, because their purpose is to reproduce production model/profile selection rather than controlled evidence against one frozen version.

Baselines therefore do not serve as selected-model smoke tests; a selected-model smoke test is an [Image Generator](../image-generator/README.md) run.

## Control fixture rule

A fixture-sending experiment may only rely on a fixture that is identifiable and reviewed, and may not also send the image that fixture was extracted from. [Generating and reviewing control fixtures](generating-control-fixtures.md) owns both rules.

## Constraints

The lab is a collection of specialized experiment instruments, not a general-purpose image-model playground. Each experiment kind has its own subject, inputs, prompt ownership, and evidence rules — which is what gives the lab strong records, and also what these constraints follow from.

- **No lab kind means "run this model with this prompt."** Every kind carries required evidence, stated on its own page's Required setup. A request with no evidence requirement is an [Image Generator](../image-generator/README.md) run.
- **General controls and provider-specific inputs are not exposed in the form.** `ImageLabSettings` supports normalized render controls and a raw provider-shaped `controlInput` bag, but the experiment form offers no general editor for either layer; curated LoRA controls on finishing and staged experiments are the main exception. A model-specific input such as the Vesper SDXL renderer's `recipe` field can exist in the provider schema and still be unreachable from the lab UI. The Image Generator's capability-driven form is where bound controls and probed provider inputs are editable.
- **Repeatability controls are limited.** The lab form has no seed control and no clone/rerun-with-one-change workflow. Even when a selected model exposes a seed input, an admin cannot hold that seed constant across a lab A/B comparison. Those affordances live on the Image Generator: an explicit seed control where the model binds one, and duplicate runs with recorded lineage.
- **A staged prompt is fitted to the pinned endpoint's own prompt budget.** The compiled program is budgeted from the model's probed prompt binding (`imagePromptBudgetFromBinding`, `@vesper/image-system`) — the same budget a chat scene compiles under, not a bench-local ceiling. The fitter trims optional detail first and never the mandatory floor, and a program that cannot express a required fact refuses before spend rather than sending a prompt Vesper already knows is incomplete.

## Recover an interrupted Civitai image

For a failed or stale experiment with a recorded Civitai workflow, open the experiment
and choose **Recover original image**. This checks that same workflow and imports its
available output into the experiment; it does not request a new image or spend another
render credit. The experiment keeps its original prompt, inputs and version evidence.
If Civitai is still processing or temporarily unavailable, use the same action again
later. Old runs without a usable receipt cannot be recovered this way.

## Failure records

Lab failures settle onto the experiment instead of throwing away the attempt. Stable lab reasons include missing input, unpinned version, invalid/unreviewed control, control-source contamination, capacity overflow, invalid source experiment, invalid subject binding, an undescribable subject, unavailable identity reference, unsupported settings, invalid preprocessor output, and provider render failure.

That persistence is intentional: a failed experiment is still evidence about why a test could not be run.
