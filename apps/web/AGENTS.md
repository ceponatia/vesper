# Web app

- Put Next.js App Router pages and route handlers in `src/app`, reusable UI in
  `src/components`, and client data access in `src/lib/client`. Reuse primitives
  in `src/components/ui` and the established client data helpers.
- Keep route handlers thin. Apply the existing auth and authorization helpers,
  validate input, call the owning service, and shape the response. Keep
  services, persistence, auth implementation, and provider runtime in
  `src/server`. Keep client-importable modules clear of server-only imports.
- Keep app-specific schemas and registries under `src/contracts` pure. Extend
  the owning registry for game vocabulary so consumers share one definition.
- Keep the active image catalog, workflow eligibility, credentials, image
  storage, and task cleanup in their app services. Use the declared
  [image-system API](../../packages/image-system/README.md) for shared planning
  and execution instead of creating a parallel render path.
- Before changing `src/server/engine`, identify the owning lane.
  [Character chat](../../docs/character-chat/README.md) and the
  [successor simulation](../../docs/engine/README.md) have distinct state
  authorities. Reuse mechanisms shared by both lanes.

See [architecture](../../docs/architecture.md), [UI conventions](../../docs/ui/conventions.md),
and the [app verification guide](../../docs/testing.md).
