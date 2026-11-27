# Image system

- Start with the [public API and source map](README.md). Follow the owning
  [image reference](../../docs/images/README.md) for behavior changes.
- Keep application-specific authorization, model selection, credentials, data
  storage, and image processing in the host. Pass resolved values into the
  package through its declared entry points.
- Keep browser-safe modules out of `src/server/`. Use named public exports and
  keep adapter lookup, transport internals, and provider receipts on the server.
- Preserve the existing plan, submission, and recovery semantics. Run package
  and application gates in GitHub Actions under the root verification rules.
