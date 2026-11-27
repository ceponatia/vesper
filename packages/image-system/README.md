# @vesper/image-system

An application starts with two entry points.

- `@vesper/image-system` provides `listCapabilities(catalog, endpointId?)`, catalog
  and report types, and schemas for model and profile records. Pass the
  endpoints your application has approved. An empty result for an endpoint
  lookup means the endpoint is unknown to that catalog. A returned entry can
  explicitly mark an operation unsupported. Older rows with no input inventory
  leave unlisted controls unknown. Capability reads are offline.
- `@vesper/image-system/server` provides `createImageSystem(options)`. Configure
  provider bindings, runtime settings, and any required receipt recorder once
  on the server. `runImage(request, context?)` and `previewImage(request, context?)`
  take a resolved endpoint, a host-minted candidate ID, an operation, a prompt,
  and optional reference bytes, controls, shape, revision, render policy, and
  execution policy. See the [standalone consumer](fixtures/consumer/run.mjs)
  for a complete offline example with a single package dependency.

The host owns catalog eligibility, deliberate selection fallback, authoring,
access control, credentials, storage and upstream cleanup. The image system
checks the requested operation, resolves the seed, applies the existing model
adapter where available, and compiles the render plan. A registered
transport can serve a generic endpoint without an adapter. The image system
dispatches to one binding and leaves provider budgets and transport mechanics
with that binding.

By default the request operation must match the endpoint profile's operation.
A host that routes individual attempts can configure `allowsOperationOverride`
to approve a specific endpoint and requested operation. The profile must still
be enabled, bound to the endpoint's model, and eligible for its saved operation.
The model must support the requested input shape. The planner uses the saved
profile. The provider binding, report, and edit reference check use the
requested operation.

`previewImage` uses the same planner as `runImage`. It reads configuration and
can resolve a LoRA through the host's read-only resolver. It performs zero
provider submissions and zero receipt writes. A failure returns the same
report and diagnostic shape as `runImage`. A success returns an in-memory
`PreparedImageRender` with the intent, plan, and resolved seed for trusted
server use. The plan can contain prompts, reference bytes, and LoRA locators.
Keep the handle on the server and treat its plan, intent, and bytes as read-only.
The host owns any public projection of the plan.

`runPreparedImage(preview, context?)` dispatches the saved plan through the
same image-system instance. The operation reuses the seed, control values,
and reference order from preview. Receipt prerequisites apply before dispatch.
Every call initiates a separate execution. The host owns authorization,
duplicate-request handling, and the decision to reuse a plan for multiple
outputs.

Hosts that compile a request under separate evaluation rules can opt into
`pinnedProviders` and call `runPinnedImage(request, context?)`. The model's
catalog pin must match the explicit version, and only the exact provider's
pinned binding can execute. The host owns operation eligibility and the
compiled payload. The binding receives that payload unchanged and owns
preparation and any receipt checkpoint required by its transport. The report
keeps the resolved model, revision and submission evidence. The host's
payload stays private and the profiled `planned` field is null.

A result contains an artifact list and a report, including on failure. The
report separates planned values, evidence of submission, and observed provider
results. An unconfirmed submission has an unknown count. Missing usage and
cost are unknown. A cost value supplied by a transport declares its unit
(such as USD or credits) and whether the value was reported or estimated.
Artifact bytes, planner refusal context, and optional server compatibility
details stay out of the report. Persist or serialize the report explicitly.

A binding that requires a private receipt must declare that requirement.
The image system checks that the host configured a recorder before dispatch.
The transport awaits an affirmative write acknowledgement at the checkpoint
where the upstream receipt becomes available. It can then continue to the
applicable poll or download. The receipt travels separately from the report
and from output storage.

Vesper's canonical avatar, New Variant, generated reference views, and
admin Image Generator use this API for provider execution. The gameplay
binding serves scenes, selfies, chat look and place anchors, and item and
location images. The Generator also uses prepared previews for its
pre-submission checks and run history. Image Lab baselines and recipes record
and dispatch the same prepared plan. Raw Lab probes and fingerprinted
identity-trial requests use pinned bindings. Each flow owns its authorization,
prompt and reference selection, and persistence lifecycle.

## Additional entry points

- `@vesper/image-system/catalog` covers model and profile configuration,
  provider identity, capabilities, and LoRA configuration.
- `@vesper/image-system/authoring` covers prompt programs and the vocabulary
  hosts use to project a subject or scene into them.
- `@vesper/image-system/identity` and `@vesper/image-system/lab` expose their
  browser-safe contracts, geometry, and recipe data.
- `@vesper/image-system/server/replicate` is the Replicate host adapter. The
  host supplies credentials and timeouts and owns the submission lifecycle.
  Pinned pose and depth extraction uses its preprocessor method. Vesper runs
  local Sharp extraction in the app.

The root, catalog, authoring, identity, and lab entries are browser-safe.
Both server entries are blocked by the browser export condition. Applications
import by package name and scripts use the same APIs.

## Source map

- `src/core/` owns pure image logic including planning, capabilities and
  profiles, prompt programs, identity, lab recipes, and provider diagnostics.
- `src/models/` owns family behavior and exact endpoint lookup. The core
  accepts any adapter behavior it needs as input.
- `src/server/` owns execution and has the only path to the credentialed
  Replicate transport in `src/server/providers/replicate/`. Vesper supplies
  configured Replicate, Civitai, and Wiro bindings from its application server.

CI's workspace package tests include the [standalone consumer](fixtures/consumer/)
and the core, adapter, and transport suites. The application integration suite
owns evidence for Vesper authorization, budget, persistence, and recovery.
