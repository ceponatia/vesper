import type { NextRequest } from "next/server";
import { and, eq } from "drizzle-orm";
import { parseOr } from "@/lib/parse";
import { db, items } from "@/server/db";
import {
  deleteEntityImages,
  emptyItemExtras,
  findViewable,
  invalidCoverageIds,
  itemExtrasSchema,
  itemPatchSchema,
  jsonError,
  jsonOk,
  queueEmbedRefresh,
  readBody,
  toPublicItem,
  withOwnedEntity,
  withUser,
  normalizeItemExtras,
} from "@/server/api";

 type Params = { id: string };

async function findItem(ownerId: string, id: string) {
  const [row] = await db()
    .select()
    .from(items)
    .where(and(eq(items.id, id), eq(items.ownerId, ownerId)))
    .limit(1);
  return row ?? null;
}

const withOwnedItem = (
  handler: Parameters<typeof withOwnedEntity<Params, NonNullable<Awaited<ReturnType<typeof findItem>>>, "item">>[2],
) =>
  withOwnedEntity(
    "item",
    (user, params) => findItem(user.id, params.id),
    handler,
  );

export const GET = withUser<Params>(async (user, _req, ctx) => {
  const { id } = await ctx.params;
  const row = await findViewable("item", id, user.id);
  if (!row) return jsonError("not_found", "item not found", 404);
  const mine = row.ownerId === user.id;
  return jsonOk({ item: mine ? row : toPublicItem(row), mine });
});

export const PATCH = withOwnedItem(async (user, entity, req: NextRequest, ctx) => {
  const { id } = await ctx.params;
  const body = await readBody(req, itemPatchSchema);
  if (!body.ok) return body.response;
  const existing = entity.value;

  const update: Partial<typeof items.$inferInsert> = {};
  if (body.value.name !== undefined) update.name = body.value.name;
  if (body.value.kind !== undefined) update.kind = body.value.kind;
  if (body.value.description !== undefined) update.description = body.value.description;
  if (body.value.tags !== undefined) update.tags = body.value.tags;
  if (body.value.visibility !== undefined) update.visibility = body.value.visibility;
  if (body.value.definition !== undefined || (body.value.kind !== undefined && body.value.kind !== existing.kind)) {
    const current = parseOr(itemExtrasSchema, existing.definition, emptyItemExtras(), undefined, "items.definition");
    const merged = { ...current, ...body.value.definition };
    const invalid = invalidCoverageIds(merged.coverage);
    if (invalid.length > 0) {
      return jsonError("invalid_coverage", `unknown body locations: ${invalid.join(", ")}`, 400);
    }
    // Explicit null unsets a category override after merging; a change of
    // Category or Kind also drops a Bra override even if the client omitted it.
    update.definition = normalizeItemExtras(merged, body.value.kind ?? existing.kind);
  }
  if (Object.keys(update).length === 0) return jsonOk({ item: existing });

  const [row] = await db()
    .update(items)
    .set(update)
    .where(and(eq(items.id, id), eq(items.ownerId, user.id)))
    .returning();
  if (!row) return jsonError("not_found", "item not found", 404);
  queueEmbedRefresh("item", id);
  return jsonOk({ item: row });
});

export const DELETE = withOwnedItem(async (user, entity) => {
  const id = entity.value.id;
  await db().delete(items).where(and(eq(items.id, id), eq(items.ownerId, user.id)));
  void deleteEntityImages("item", id, user.id).catch(() => undefined);
  return jsonOk({ ok: true });
});
