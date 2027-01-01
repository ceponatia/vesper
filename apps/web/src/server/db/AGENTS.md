# Database schema and persistence

- Find a table's family in [schema.ts](schema.ts), then edit its definition in
  `schema/`. Keep the facade's named export for Drizzle Kit and the app client.
  Schema modules import their dependencies directly, not through the facade.
- Keep the Worlds branch tables independent of Chat. The linking records
  belong in [simulation-chat.ts](schema/simulation-chat.ts), downstream of both.
- A file move must preserve the schema; verify it against the committed
  snapshot with [the schema test](../../../../../scripts/db-schema-snapshot.test.ts).
- For a change to persisted structure or data, follow
  [vesper-db-change](../../../../../.agents/skills/vesper-db-change/SKILL.md)
  and the [database reference](../../../../../docs/database/README.md).
