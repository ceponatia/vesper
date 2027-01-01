# Focused chat-state HTTP resources

The character-chat persistence model remains split between per-character `ChatState` and chat-wide `ChatScenario`; these HTTP resources reflect those ownership boundaries instead of exposing one general mutation object.

- [Scenario](scenario.yaml): chat-wide authoring, owned by the
  [scenario handler](../../../apps/web/src/app/api/chats/[chatId]/scenario/route.ts).
- [Participant state](participant-state.yaml): per-character live state, owned by the
  [participant-state handler](../../../apps/web/src/app/api/chats/[chatId]/participants/[characterId]/state/route.ts).
- [Wardrobe](wardrobe.yaml): garment-backed state for a
  [participant](../../../apps/web/src/app/api/chats/[chatId]/participants/[characterId]/wardrobe/route.ts)
  or the [player](../../../apps/web/src/app/api/chats/[chatId]/player/wardrobe/route.ts).
- [Player state](player-state.yaml): selected persona, owned by the
  [player-state handler](../../../apps/web/src/app/api/chats/[chatId]/player-state/route.ts).
- [Inspector state](inspector-state.yaml): owner/debug state, owned by the
  [canonical inspector handler](../../../apps/web/src/app/api/admin/chat-inspector/[chatId]/participants/[characterId]/state/route.ts).

`GET /api/chats/{chatId}/state` remains the aggregate UI/read projection. Its PATCH is deprecated compatibility only: first-party writes are dispatched to the focused resources, inspector fields return `410 inspector_state_moved`, and Worlds-owned values cannot be shadow-written.

Presence remains on `PATCH /api/chats/{chatId}/participants/{characterId}`. The relationship matrix routes remain separate.

## Shared write rules

- Focused PATCHes retain the existing `409 chat_busy` guard.
- A scenario-only write never seeds a `character_chat_state` row.
- A participant-state write never saves `ChatScenario`.
- Persona changes reset the player wardrobe on the server only when the selected persona actually changes.
- Garment instances remain the single wardrobe authority; worn ids are projections and rejected operations are returned as diagnostics.
- Worlds-routed primary meters, relationship scalars, wardrobe, and calendar authority cannot be changed through character-chat compatibility fields.
- Retake/regenerate snapshot and rollback use the same persistence model.
