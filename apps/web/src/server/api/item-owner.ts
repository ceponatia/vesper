import { and, eq } from "drizzle-orm";
import { db, items } from "@/server/db";

export interface ItemImageParams { id: string }

export async function loadOwnedItemImageResource(user: { id: string }, { id }: ItemImageParams): Promise<ItemImageParams | null> {
  const [row] = await db().select({ id: items.id }).from(items)
    .where(and(eq(items.id, id), eq(items.ownerId, user.id))).limit(1);
  return row ?? null;
}
