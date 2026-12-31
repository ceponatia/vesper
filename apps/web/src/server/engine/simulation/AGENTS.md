# Worlds character initialization

For character seeding and identity changes, follow
[ADR 002](../../../../../../docs/decisions/002-world-character-copies.md).
Each world owns its complete character copy. Keep `starter-world.ts` and
the provisioning route consistent. Preserve earned state across manual
imports and keep replay independent of the current Library profile.
