# Worlds character initialization

For character seeding and identity changes, follow
[ADR 002](../../../../../../docs/decisions/002-world-character-copies.md).
Each world owns its complete character copy. Keep `starter-world.ts` and
the provisioning route consistent. Preserve earned state across manual
imports and keep replay independent of the current Library profile.

## Command projections

Follow the [command transaction protocol](../../../../../../docs/engine/commands-events.md#transaction-protocol). Share only the immutable appended event rows. Do not prefetch mutable projections or reorder the observation, knowledge, relationship, soft-canon, and outbox folds.
