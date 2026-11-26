# @vesper/image-system

An application starts with two imports from this package.

- `@vesper/image-system` provides `listCapabilities(catalog, endpointId?)`, catalog
  and report types, and schemas for model and profile records. Pass the
  endpoints your application has approved. An empty result for an endpoint
  lookup means the endpoint is unknown to that catalog. A returned entry can
  explicitly mark an operation unsupported. Older rows with no input inventory
  leave unlisted controls unknown. Capability reads are offline.
- `@vesper/image-system/server` provides `createImageSystem(options)`. Configure
  provider bindings, runtime settings, and any required receipt recorder once
  on the server. The returned `runImage(request)` takes a resolved endpoint,
  a host-minted candidate ID, an operation, a prompt, and optional reference
  bytes, controls, shape and revision. See the [standalone consumer](fixtures/consumer/run.mjs)
  for a complete offline example with a single package dependency.

The host owns catalog eligibility, deliberate selection fallback, authoring,
access control, credentials, storage and upstream cleanup. The image system
checks the requested operation, resolves the seed, applies the existing model
adapter where available, and compiles with `@vesper/image-core`. A registered
transport can serve a generic endpoint without an adapter. The image system
dispatches to one binding and leaves provider budgets and transport mechanics
with that binding.

A result contains an artifact list and a report, including on failure. The
report separates planned values, evidence of submission, and observed provider
results. An unconfirmed submission has an unknown count. Missing usage and
cost are unknown. A cost value supplied by a transport declares its unit
(such as USD or credits) and whether the value was reported or estimated.
Artifact bytes and optional server compatibility details stay out of the
report. Persist or serialize the report explicitly.

A binding that requires a private receipt must declare that requirement.
The image system checks that the host configured a recorder before dispatch.
The transport awaits an affirmative write acknowledgement at the checkpoint
where the upstream receipt becomes available. It can then continue to the
applicable poll or download. The receipt travels separately from the report
and from output storage.

The canonical avatar provider call uses this API. The order for adopting it
in the remaining Vesper lanes is the portrait reference-edit variant, the
benches with their durable receipts, then scene and fallback paths. Each
lane keeps its own authorization and persistence lifecycle.
