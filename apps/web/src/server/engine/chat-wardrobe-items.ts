import { and, eq, inArray } from "drizzle-orm";
import { db, items } from "@/server/db";

/** Validate a whole requested outfit without turning missing rows into undressing. */
export async function hasOwnedWardrobeItems(ownerId: string, itemIds: readonly string[]): Promise<boolean> {
  const ids = [...new Set(itemIds)];
  if (ids.length === 0) return true;
  const rows = await db().select({ id: items.id }).from(items)
    .where(and(eq(items.ownerId, ownerId), eq(items.kind, "clothing"), inArray(items.id, ids)));
  return rows.length === ids.length;
}
