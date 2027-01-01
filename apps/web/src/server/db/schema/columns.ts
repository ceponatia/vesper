import { text, timestamp, vector } from "drizzle-orm/pg-core";
import { newId } from "@/lib/ids";

export const id = () => text("id").primaryKey().$defaultFn(newId);

export const createdAt = () => timestamp("created_at", { withTimezone: true }).notNull().defaultNow();

export const updatedAt = () =>
  timestamp("updated_at", { withTimezone: true })
    .notNull()
    .defaultNow()
    .$onUpdate(() => new Date());

export const embedding = () => vector("embedding", { dimensions: 1536 });
