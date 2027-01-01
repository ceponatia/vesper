import { eq } from "drizzle-orm";
import { characters, db } from "../../db";

/** The same character lock serializes reservation, review and restoration. */
export type ReferenceViewTransaction = Parameters<Parameters<ReturnType<typeof db>["transaction"]>[0]>[0];

export type ReferenceViewExecutor = ReturnType<typeof db> | ReferenceViewTransaction;

export async function withReferenceViewLock<T>(
  characterId: string,
  operation: (tx: ReferenceViewTransaction) => Promise<T>,
): Promise<T> {
  return db().transaction(async (tx) => {
    await tx.select({ id: characters.id }).from(characters).where(eq(characters.id, characterId)).for("update");
    return operation(tx);
  });
}
