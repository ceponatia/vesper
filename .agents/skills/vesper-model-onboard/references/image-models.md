# Image-model onboarding

Start with `docs/image-models/README.md` and `docs/image-models/models/README.md`,
then read the relevant per-model page for provider API and drift evidence.
For implementation, use `packages/image-system/README.md` and the affected
reference under `docs/images/providers/`.

## Required capabilities

Do not recommend, onboard, or use fal.ai-hosted image models for Vesper. A
production image model must support NSFW generation, reference-image inputs,
and NSFW output from a reference edit. Verify the exact provider endpoint and
version and its policy and account restrictions; a model-family claim or a
safety-toggle field is not evidence. Runtime LoRA support is optional. When
supported and integrated, use the curated LoRA library and verify a LoRA plus
references on the exact endpoint before any production route sends one.

An unverified model can be made selectable only in the admin Image Generator
bench to gather evidence. Keep production profiles disabled, and label the
account restrictions, content and reference behavior, and output quality that
remain unverified. Bench access does not establish production suitability.
Do not run a live or paid probe without explicit scope.

## Registry and provider truth

The selectable image-model catalog is data in `image_models`, managed through
the owner-admin image-model surface. `apps/web/src/server/images/models.ts` owns
row parsing and reads; `apps/web/src/app/api/admin/self/image-models/route.ts`
creates a row by probing the provider first. Operator-added availability does
not belong in a second code list. If a built-in row must exist on a fresh
database, follow the repository's schema and migration workflow rather than
teaching seed code a second catalog.

`packages/image-system/src/server/providers/replicate/probe.ts` and the application version flow in
`apps/web/src/server/images/model-versions.ts` own provider schema discovery,
candidate comparison, smoke testing, and activation. Record the exact provider
version. `latest` and the Vesper row's active pin are different facts, and a
historical render must be judged against the stored or executed version rather
than today's provider playground.

The probe owns mechanical facts such as provider field bindings, reference
arity, optional controls, and `probedVersionId`. Do not type those from memory.
Reference capacity, supported aspects, edit kind, identity preservation, and
operator warnings include owner or visual judgment the schema cannot establish;
do not overwrite them on re-probe or infer them from a URI-shaped input.

Probe-latest is read-only but still calls the provider. A smoke test spends a
real prediction, and activation mutates the live row. Perform only the stages
authorized by the task, and report the others as unverified.

## Family behavior and package boundaries

`packages/image-system/src/models/` owns provider-neutral model-family features,
validations, execution hints, and base-slug adapter registration. Add an adapter
only when Vesper has family-specific behavior to encode; `null` is the normal
generic path. A version-pinned `owner/name:version` row must still resolve the
base-slug adapter, while similarly prefixed sibling endpoints must not inherit it.

Provider field names and active-version capability remain in the probed row.
Prompt wording lives in the prompt-program dialects. Credentialed HTTP and
prediction mechanics live under the server-only image-system source tree.
Verify that planning and sending resolve the same idempotent prompt preparation.

Wiro Seedream 5.5 uses one family adapter and exact endpoint bindings, with a
standard resolution-tier shape and an advanced explicit-dimensions shape. Read
each endpoint's own signed Tool Detail before exposing controls; matching
schemas do not establish matching policy or checkpoint weights. Layerize is a
separate multi-artifact operation: preserve its base, layers, and manifest;
never infer placement from output array order or delete upstream files before
the host confirms the complete set is stored. See
`docs/image-models/README.md` for the distinction between synthetic and live
evidence.

An endpoint advertising a field does not prove the behavior it names. For
example, a negative-prompt input is a mechanical provider capability until a
controlled image comparison shows it steers output. Keep unreviewed behavior
unknown and avoid advertising it as a semantic feature.

Potential coverage lives in the image-system probe, adapter registry, and
planning suites, and the application version or render flow that uses the
behavior. Invoke `vesper-testing` to select the smallest owner. For deployed
proof, use `verify` to confirm the active row/version, the offered surface or
profile, the provider's executed version when available, and the requested
observable result.
