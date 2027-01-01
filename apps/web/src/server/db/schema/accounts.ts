import { boolean, index, integer, pgTable, text, timestamp, uniqueIndex } from "drizzle-orm/pg-core";
import { id, createdAt, updatedAt } from "./columns";

/**
 * Accounts. Owns its core columns for Better Auth's Drizzle
 * adapter (`user` model → this table); the adapter maps by Drizzle **property
 * key**, so the keys below must match Better Auth's field names exactly
 * (`emailVerified`, `createdAt`, `updatedAt`) — the SQL column names are free.
 * `role`/`banned`/`banReason`/`banExpires` are read by the admin plugin.
 */
export const users = pgTable("users", {
  id: id(),
  email: text("email").notNull().unique(),
  name: text("name").notNull(),
  role: text("role", { enum: ["user", "admin"] }).notNull().default("user"),
  /** Better Auth: set true once an email is verified (magic-link/OAuth). */
  emailVerified: boolean("email_verified").notNull().default(false),
  /** Better Auth profile image URL (OAuth avatar); null for password sign-ups. */
  image: text("image"),
  /**
   * The persona pre-selected for new chats — the
   * middle rung of `resolveChatPersona`'s ladder, so one-time setup still works and
   * the per-chat pick is an override rather than a chore on every new conversation.
   *
   * A **soft pointer** (no FK), like `characters.avatar_image_id`: the resolver's
   * lookup is owner-strict, so a dangling id simply misses and falls through to the
   * account name rather than erroring. The persona DELETE route clears it anyway.
   */
  defaultPersonaId: text("default_persona_id"),
  /** Admin plugin ban fields — null/false ⇒ not banned. */
  banned: boolean("banned"),
  banReason: text("ban_reason"),
  banExpires: timestamp("ban_expires", { withTimezone: true }),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
});

/**
 * Better Auth session tokens. Named `auth_sessions` to avoid the
 * collision with the game `sessions` table; mapped via the adapter's `schema`
 * option (`session` model → this table). `impersonatedBy` is the admin plugin's
 * column, set when a dev/admin session is impersonating another user.
 */
export const authSessions = pgTable(
  "auth_sessions",
  {
    id: id(),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    token: text("token").notNull().unique(),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    ipAddress: text("ip_address"),
    userAgent: text("user_agent"),
    impersonatedBy: text("impersonated_by"),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [index("auth_sessions_user_idx").on(t.userId)],
);

/** Better Auth credential + OAuth links (`account` model → this table). */
export const accounts = pgTable(
  "accounts",
  {
    id: id(),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    accountId: text("account_id").notNull(),
    providerId: text("provider_id").notNull(),
    accessToken: text("access_token"),
    refreshToken: text("refresh_token"),
    idToken: text("id_token"),
    accessTokenExpiresAt: timestamp("access_token_expires_at", { withTimezone: true }),
    refreshTokenExpiresAt: timestamp("refresh_token_expires_at", { withTimezone: true }),
    scope: text("scope"),
    /** Hashed password for the `credential` provider; null for OAuth links. */
    password: text("password"),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [index("accounts_user_idx").on(t.userId)],
);

/** Better Auth one-time tokens — email verification, magic links (`verification` model). */
export const verifications = pgTable(
  "verifications",
  {
    id: id(),
    identifier: text("identifier").notNull(),
    value: text("value").notNull(),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [index("verifications_identifier_idx").on(t.identifier)],
);

/**
 * Durable per-account credential backoff — the half of the sign-in defense that
 * must survive a restart.
 *
 * The per-IP window in `server/api/rate-limit.ts` is in memory on purpose: a
 * seconds-scale burst bound is harmless to lose. This is not that. An attacker
 * guessing a known address rotates source addresses to defeat any IP-keyed
 * limit and crash-loops or simply waits out a deploy to clear an in-memory one,
 * so the count that actually bounds guessing against ONE account is accounted in
 * Postgres — the same reasoning that puts `usage_counters` here, applied to a
 * security budget rather than a cost one.
 *
 * `subject` is a salted digest of the normalized address, never the address:
 * the row is created for whatever a caller submits, so storing it verbatim
 * would make this table a log of attempted emails and a place to park arbitrary
 * attacker text. One row per attacked account; `server/retention/credentials.ts`
 * reaps the decayed ones.
 */
export const credentialFailures = pgTable(
  "credential_failures",
  {
    id: id(),
    /** `credentialSubject()` digest (server/auth/credential-guard.ts). */
    subject: text("subject").notNull(),
    /** Consecutive failed credential checks; capped, since the delay saturates first. */
    failures: integer("failures").notNull().default(0),
    lastFailureAt: timestamp("last_failure_at", { withTimezone: true }).notNull(),
    /** When the next attempt is admitted. In the past ⇒ no delay is owed. */
    retryAt: timestamp("retry_at", { withTimezone: true }).notNull(),
    /**
     * An operator-granted window during which the backoff does not refuse, so an
     * owner locked out by a sustained attack can get in. Null except while a
     * grant is live; cleared with the row on a successful sign-in.
     */
    bypassUntil: timestamp("bypass_until", { withTimezone: true }),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    /** The compare-and-swap target — `ON CONFLICT` needs this unique, not merely indexed. */
    uniqueIndex("credential_failures_subject_idx").on(t.subject),
    /** The retention pass scans by age. */
    index("credential_failures_last_failure_idx").on(t.lastFailureAt),
  ],
);
