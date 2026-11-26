# Text model adapters

- Keep semantic decoding features, model-family defaults and quirks, and host
  bindings separate. Encode supported controls through the owning host mapping.
- Preserve the ordinary gateway path when adapter lookup returns no match.
  Keep provider clients, credentials, and network calls in the application.

See the [package README](README.md) and [text-model reference](../../docs/text-models/README.md).
