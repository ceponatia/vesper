# Engine

- Pick the state authority before editing. [Character Chat](../../../../../docs/character-chat/README.md)
  uses the chat exchange and its tracked chat state; start at [chat-pipeline.ts](chat-pipeline.ts) and the
  [pipeline reference](../../../../../docs/character-chat/pipeline.md).
- [Worlds](../../../../../docs/engine/README.md) owns durable simulation state through
  [simulation/](simulation/) and [sim-exchange/](sim-exchange/). Follow their narrower rules for
  transactions and projections.
- Reuse a mechanism shared by both lanes; do not give one lane a second writer for the other's state. A
  conversation is not authority to mutate a world projection.
- Keep Character Chat's automatic social plans retired. Authored schedules and Worlds simulation
  commitments are different responsibilities.
- For Chat recall, follow [memory ownership](../memory/AGENTS.md) and the exchange wiring in
  [chat-memory.ts](chat-memory.ts).
