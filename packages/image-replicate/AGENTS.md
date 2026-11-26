# Replicate transport

- Keep this package server-only. It owns wire payloads, prediction submission
  and polling, output handling, and transport failure and retry semantics.
- Inject resolved configuration from the app. Keep ambient environment reads
  in the app runtime and render policy with the planning caller.
- Preserve the distinction between startup retry and rerunning a prediction that
  executed. A startup retry requires a terminal prediction with no evidence of
  execution. Preserve the failure when execution started or cancellation is
  unconfirmed.

See the [package README](README.md) and [image provider reference](../../docs/images/providers/README.md).
