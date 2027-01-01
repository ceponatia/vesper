# Chat memory

- Separate recall by memory group. Apply supplied viewpoint eligibility before relevance, pinned, recency, and
  limit selection; start at [witness-eligibility.ts](witness-eligibility.ts) and the [memory
  reference](../../../../../docs/memory.md).
- Keep narrator-facing recall free of private and out-of-character material. Do not widen eligibility to
  recover a missing hit.
- Preserve source-message provenance through edits, retakes and deletion, and the asymmetry that protects
  pinned facts during supersedence. See the [persistence
  rules](../../../../../docs/database/chat-memory.md).
- Preserve embedder isolation and degraded retrieval. Worlds event-sourced knowledge is owned by the
  [simulation engine](../../../../../docs/engine/README.md), not this store.
