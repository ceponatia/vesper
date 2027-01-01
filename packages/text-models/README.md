# @vesper/text-models

Pure, portable descriptions of measured text-model behavior. The package
does not choose a provider, hold credentials, or make network calls. It
exposes a single public entrypoint: [src/index.ts](src/index.ts).

| Start here                        | Source                         |
| --------------------------------- | ------------------------------ |
| Resolve an exact model identifier | [registry.ts](src/registry.ts) |
| Declare or bind a profile         | [composer.ts](src/composer.ts) |
| Find a semantic sampling feature  | [features/](src/features/)     |
| Find its setting or wire spelling | [hosts/](src/hosts/)           |
| Inspect measured family adapters  | [families/](src/families/)     |

The [text-model reference](../../docs/text-models/README.md) owns the
binding, merge, no-adapter, and portability rules. Its
[application join](../../docs/text-models/README.md#where-an-application-joins-it-to-a-call)
explains where the host builds the request.
