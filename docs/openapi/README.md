# Vesper OpenAPI specifications

These hand-maintained OpenAPI 3.1 files describe Vesper's authenticated
first-party HTTP API, not a public third-party API or the full route inventory.

## Coverage and source

| Specification                              | Primary route families                                             |
| ------------------------------------------ | ------------------------------------------------------------------ |
| [chats.yaml](chats.yaml)                   | Conversations, transcript, chat state, scenes, Worlds provisioning |
| [characters.yaml](characters.yaml)         | Character library, authoring, cloning, portraits, relationships    |
| [items.yaml](items.yaml)                   | Item library, authoring, classification, item images               |
| [locations.yaml](locations.yaml)           | Location library, map links, cloning, location images              |
| [images.yaml](images.yaml)                 | Gallery lifecycle and image delivery                               |
| [Focused chat state](chat-state/README.md) | Scenario, participant state, wardrobe, persona, inspector state    |

For a documented operation, start with its `x-vesper-source` locator or the
source links on the focused index. For transport and other routes see the
[HTTP and streaming reference](../streaming-api.md).

The inspector-state specification is a focused owner/debug contract, not
general admin API coverage. Where an [inspector mirror](../character-chat/api.md#the-self-mirror)
re-exports the handler, maintain the canonical implementation and preserve
both URLs. Unlisted admin, test, and internal worker routes are not covered.

## Conventions

- `x-vesper-auth` records the session requirement used by Vesper's server
  authorization wrappers rather than inventing a wire-level cookie name.
- Complex simulation, character-profile, and image metadata objects remain
  extensible here; their canonical schemas live in TypeScript contracts.
- Update the documented operation when its request validation, response
  status, pagination/cursor behavior, or capability restrictions change.
