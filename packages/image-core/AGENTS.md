# Image core

- Own provider-neutral render contracts, intent and planning, reference roles,
  capability bindings, and render provenance. Bind controls through declared
  capabilities and keep the fingerprint aligned with the compiled request.
- Keep planning deterministic from explicit inputs. Resolve network, database,
  and app state in the caller before planning.
- Keep family-specific adapter behavior in the owning model layer and provider
  calls at the transport boundary. Pass resolved runtime facts into the shared
  planner.

See the [package README](README.md) and [image-system reference](../../docs/images/README.md).
