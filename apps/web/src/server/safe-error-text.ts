import { DrizzleQueryError } from "drizzle-orm/errors";

/** Drizzle includes bind values in its message, and the database cause can repeat them. */
export function safeErrorText(error: unknown): string {
  const seen = new Set<object>();
  let current = error;
  while (typeof current === "object" && current !== null && !seen.has(current)) {
    if (current instanceof DrizzleQueryError) return "database query failed";
    seen.add(current);
    current = (current as { cause?: unknown }).cause;
  }
  return error instanceof Error ? error.message : String(error);
}
