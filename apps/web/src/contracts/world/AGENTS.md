# Character profiles

When changing `profile.ts`, check how affected fields survive a complete,
independent character copy in each world and a selective manual import.
Follow [ADR 002](../../../../../docs/decisions/002-world-character-copies.md).
Update the exhaustive field map in `character-import.ts` for new fields,
including nested members. Keep the schema pure. Resolve ownership and imports in the Worlds services,
and keep ordinary Character Chat's profile handling separate.
