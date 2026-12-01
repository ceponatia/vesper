import { and, eq } from "drizzle-orm";
import { db, items } from "@/server/db";

export async function ownsItem(ownerId: string, id: string): Promise<boolean> {
  const [row] = await db().select({ id: items.id }).from(items)
    .where(and(eq(items.id, id), eq(items.ownerId, ownerId))).limit(1);
  return Boolean(row);
}
