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

The Wiro Seedream 5.5 generation and edit endpoints share a family adapter.
Their two provider profiles and endpoint identities are documented in the
[image-model reference](../../docs/image-models/README.md#seedream-55-on-wiro).
Hosts can call `imageModelProviderInputProblem(model, input)` from the server
entry to check family constraints against the assembled provider payload.

## Layer extraction

Import `runWiroLayerize(request, binding)` from
`@vesper/image-system/server/layerize` to split one prepared still PNG.
The request takes source bytes, an optional prompt, and an optional maximum
image count including the base. It defaults to three output images at 1K.

The binding supplies Wiro submission and polling, allowed and bounded file
downloads, and a raster decoder. Record any private task receipt inside
`runTask` before polling. The operation validates the request and complete
stack and returns base bytes, canvas dimensions, and each ordered layer's
bytes and placement. The host controls authorization, persistence, and
provider cleanup. The
[standalone fixture](fixtures/consumer/layerize.mjs) uses a fake binding with no
network, application, or storage dependency.

The synthetic manifest has exactly one JSON file listed in Task Detail.
Each manifest `data[].url` must identify an exact task output URL, and the
task's name must match that URL's basename. The base has `z_index` zero.
Each downloaded file must match its declared byte count when supplied.
Layer order is consecutive and each `bounding_box.absolute` gives
`[left, top, right, bottom]` in base pixels. Each layer PNG must carry alpha,
match its rectangle's size, and fit the base. Unknown manifest keys, extra
files, and missing files fail validation. This contract is fixture evidence.
See the [provider evidence](../../docs/image-models/README.md#seedream-55-on-wiro)
and the [Vesper bench opt-in](../../docs/image-generator/runs.md#split-into-layers).

## Additional entry points

- `@vesper/image-system/catalog` covers model and profile configuration,
  provider identity, capabilities, and LoRA configuration.
- `@vesper/image-system/authoring` covers prompt programs and the vocabulary
  hosts use to project a subject or scene into them.
- `@vesper/image-system/identity` and `@vesper/image-system/lab` expose their
  browser-safe contracts, geometry, and recipe data.
- `@vesper/image-system/layerize` exposes the operation's identity and request
  constants for browser-safe consumers.
- `@vesper/image-system/server/replicate` is the Replicate host adapter. The
  host supplies credentials and timeouts and owns the submission lifecycle.
  Pinned pose and depth extraction uses its preprocessor method. Vesper runs
  local Sharp extraction in the app.

The root, catalog, authoring, identity, lab, and layerize entries are browser-safe.
The server entries are blocked by the browser export condition. Applications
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
