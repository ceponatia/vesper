# Image model adapters

- Compose shared semantic features into family adapters. Put family-specific
  request checks, preparation hooks, and execution hints in the adapter.
- Read actual provider fields and supported controls from the probed model
  record. Keep wire field names out of semantic features.
- Preserve the ordinary render path when adapter lookup returns no match.
  Leave provider IO to the runtime and transport.

See the [package README](README.md) and [image-model reference](../../docs/image-models/README.md).
