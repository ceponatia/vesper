# Baseline portrait

A `baseline_portrait` is the comparison arm for portrait/variant work. It answers: **what does Vesper's production portrait profile do for this character with this instruction?**

It is not a generic selected-model render.

## Required setup

- One character.
- An instruction/prompt.
- The character must have a canonical avatar that the production variant profile can use as its identity anchor.

The client sends no ordered lab inputs for this kind. The baseline runner resolves its own production reference.

## What actually runs

The runner resolves the production `variant` image profile, loads the character's canonical avatar, and dispatches a prepared image-system plan with that reference.

The admin's instruction becomes the base prompt. The experiment records the profile selected by production and the reference-planning outcome.

## The model is not selectable

The **Production baseline** choice resolves the production `variant` profile and records that profile’s model. See [model and version behavior](README.md#modelversion-behavior-at-a-glance).

## Version behavior

Baselines do not require an exact provider version pin. Production follows the active profile/model configuration, and this experiment's purpose is to reproduce that behavior. The row may therefore have no `requestedVersionId`.

## Verdicts

Baselines intentionally have no verdict. They are comparison arms, not a question such as control obedience or identity repair.

## Execution path

`apps/web/src/server/images/image-lab-baseline.ts` → `runBaseline(..., "variant")` → production profile resolution → prepared image-system dispatch.

## Best use

Create a portrait baseline beside a controlled portrait when you want the same authored instruction compared between the normal production profile and the lab's production-shaped control recipe. Do not use it as a model smoke test.

## Portrait comparison

In **Image Lab → Baseline portrait**, select a model in the **Model** field to
compare the accepted portrait and written instruction on that endpoint. **Production
baseline** remains the default and resolves the variant profile. A comparison
uses one owner-scoped accepted portrait, the selected endpoint's defaults, and the
same hidden Lab output store. It records the exact endpoint with no revision pin.

A Wiro comparison requires an enabled endpoint, a matching signed Tool Detail,
reference editing, and default values for any required provider controls. Wiro
does not expose an immutable revision, so it is unavailable for pinned Lab
experiments and identity trials. Scene and Portrait Studio require task profiles
and a render path with durable Wiro task tracking.

Vesper saves the private Wiro receipt before polling. Upstream deletion follows a
committed, readable canonical Lab output. If import fails, Vesper holds the
receipt and upstream files for recovery and blocks deletion of that experiment.
A delete request for a completed comparison retries any outstanding cleanup
before removing the local output and experiment.
