# Worlds creation

When changing character provisioning in this route or its [Worlds service](../../../server/engine/simulation/successor-chats/provisioning.ts) and
[wardrobe seed](../../../server/engine/simulation/successor-chats/wardrobe-seed.ts), follow [ADR 002](../../../../../../docs/decisions/002-world-character-copies.md).
Each world needs an independent copy of the complete Library character.
Treat the initial outfit and relationship as starting conditions. A retry
must preserve the existing copy. Only a manual import may apply selected
Library changes to it.
