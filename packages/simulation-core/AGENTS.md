# Simulation core

- Keep command validation, event and projection contracts, and replay kernels
  pure. Pass story time explicitly and use seeded draws. Preserve persisted
  identities and the results of replaying stored events.
- Keep durable stores and application authorization in the app. Leave narration
  and rendering to their owning layers.
- Import through the exact subpaths declared in [the package manifest](package.json).
  Expose new public modules through exact subpaths and keep the package root
  free of a broad barrel.

See the [package README](README.md) and [simulation kernel reference](../../docs/engine/kernel.md).
