import { readFileSync, readdirSync } from "node:fs";
import { generateDrizzleJson, generateMigration, type DrizzleSnapshotJSON } from "drizzle-kit/api";
import { expect, it } from "vitest";
import { schema } from "@/server/db";

it("discovers the committed PostgreSQL schema through the facade without emitting migration SQL", async () => {
  const metadata = new URL("../drizzle/meta/", import.meta.url);
  const latest = readdirSync(metadata)
    .filter((file) => /^\d+_snapshot\.json$/.test(file))
    .sort((a, b) => Number.parseInt(a, 10) - Number.parseInt(b, 10))
    .at(-1);
  if (!latest) throw new Error("No committed Drizzle schema snapshot found");

  const previous = JSON.parse(readFileSync(new URL(latest, metadata), "utf8")) as DrizzleSnapshotJSON;
  const current = generateDrizzleJson(schema, previous.prevId);
  // Drizzle allocates a fresh snapshot ID. Rename bookkeeping belongs to
  // migration history, not the serialized table definitions.
  const structural: unknown = JSON.parse(JSON.stringify({ ...current, id: previous.id, _meta: previous._meta }));
  expect(structural).toEqual(previous);
  await expect(generateMigration(previous, current)).resolves.toEqual([]);
});
