# Shared contracts

- Keep this package to cross-workspace primitives: diagnostics, boundary
  parsing, the shared FNV-1a string hash, and fixed-point math. Put app and
  domain schemas in their owning workspaces. Add public names explicitly in
  `src/index.ts`; do not publish workspace internals via a wildcard export.
- Preserve browser and server portability. Keep Node-only APIs and runtime
  configuration out of these primitives.
- Treat changes to persisted hash values or deterministic numeric results as
  compatibility decisions. Check existing consumers and golden fixtures before
  changing either primitive.

See the [package README](README.md) and [resilience reference](../../docs/resilience.md).
