# Application images

- This folder owns the active catalog and eligibility, owner-scoped assets, image jobs, and recovery. Find
  the lane and its entrypoint in the [image service
  map](../../../../../docs/images/README.md#where-the-code-lives).
- Share planning and dispatch through the portable [image-system
  API](../../../../../packages/image-system/README.md), not another application render path. Keep
  credentials, storage and authorization in the host application.
- [index.ts](index.ts) is the outside entrypoint and installs maintenance callbacks. Leaves use their
  owning siblings; do not bypass the initializer or publish internal helpers to simplify an import.
- For model or provider changes, use
  [vesper-model-onboard](../../../../../.agents/skills/vesper-model-onboard/SKILL.md); a working runner
  does not authorize paid execution.
