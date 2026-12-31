# Worlds narration

For character reads, follow
[ADR 002](../../../../../../docs/decisions/002-world-character-copies.md).
Resolve the world copy through `loadWorldPrimary` in `world-characters.ts`.
Use the committed cut sequence for historical narration. Never use the
Library as a fallback or call provisioning and import helpers during play.
