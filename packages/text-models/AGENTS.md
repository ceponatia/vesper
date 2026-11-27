# Text model adapters

- Keep semantic decoding features, model-family defaults and quirks, and host
  bindings separate. Keep wire field names in the host dialect; report
  unsupported settings as withheld instead of removing them from the profile.
- Match adapters by exact model ID. Preserve the ordinary gateway path when
  there is no match, and keep provider clients, credentials, and network calls
  in the application.

See the [package README](README.md) and [text-model reference](../../docs/text-models/README.md).
