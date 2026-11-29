import { and, asc, desc, eq, lt, sql } from "drizzle-orm";
import { z } from "zod";
import { characterProfileSchema } from "@/contracts";
import { generateCheckedBounded, isDemoMode } from "@/server/ai";
import { consumeDailyBudget } from "@/server/api/quota";
import { characterAppearanceBlurbs, characters, db } from "@/server/db";
import { log } from "@/server/log";
import { fenceUntrusted, UNTRUSTED_DATA_NOTICE } from "@/server/engine/prompts/untrusted";
import {
  appearanceBlurbCandidates,
  appearanceBlurbFingerprint,
  selectAppearanceBlurbFacts,
} from "./appearance-blurb-facts";

const APPEARANCE_MODEL_ID = "~deepseek/deepseek-v4-flash-latest";
const TIMEOUT_MS = 12_000;
const INTERRUPTED_AFTER_MS = 60_000;
const SWEEP_LIMIT = 8;

type PublishResult = "not_found" | "conflict" | "accepted";

function savedFacts(value: unknown) {
  const profile = characterProfileSchema.safeParse(value);
  return profile.success ? selectAppearanceBlurbFacts(profile.data) : [];
}

/** Acknowledge only the exact owner-saved revision. This transaction does no provider work. */
export async function publishCharacterAppearance(
  ownerId: string,
  characterId: string,
  expectedAuthoringRevision: number,
): Promise<PublishResult> {
  return db().transaction(async (tx): Promise<PublishResult> => {
    const [row] = await tx.select({ profile: characters.profile, revision: characters.authoringRevision })
      .from(characters)
      .where(and(eq(characters.id, characterId), eq(characters.ownerId, ownerId)))
      .for("update");
    if (!row) return "not_found";
    if (row.revision !== expectedAuthoringRevision) return "conflict";
    const facts = savedFacts(row.profile);
    const fingerprint = appearanceBlurbFingerprint(facts);
    await tx.insert(characterAppearanceBlurbs).values({
      characterId,
      fingerprint,
      authoringRevision: row.revision,
      status: facts.length ? "queued" : "empty",
      publishedAt: sql`clock_timestamp()`,
    }).onConflictDoUpdate({
      target: [characterAppearanceBlurbs.characterId, characterAppearanceBlurbs.fingerprint],
      // A repeated Publish points at the same receipt. Only a job conclusively
      // skipped before provider dispatch can be admitted again.
      set: {
        authoringRevision: row.revision,
        publishedAt: sql`clock_timestamp()`,
        status: sql`case when "character_appearance_blurbs"."failure" in ('not_dispatched', 'budget') then 'queued' else "character_appearance_blurbs"."status" end`,
        startedAt: sql`case when "character_appearance_blurbs"."failure" in ('not_dispatched', 'budget') then null else "character_appearance_blurbs"."started_at" end`,
        failure: sql`case when "character_appearance_blurbs"."failure" in ('not_dispatched', 'budget') then null else "character_appearance_blurbs"."failure" end`,
      },
    });
    return "accepted";
  });
}

/** The newest Publish chooses the artifact. Owner and visibility are independent. */
export async function readCharacterAppearanceState(ownerId: string, characterId: string) {
  const [row] = await db().select({
    fingerprint: characterAppearanceBlurbs.fingerprint,
    blurb: characterAppearanceBlurbs.blurb,
    status: characterAppearanceBlurbs.status,
    failure: characterAppearanceBlurbs.failure,
  }).from(characterAppearanceBlurbs)
    .innerJoin(characters, eq(characters.id, characterAppearanceBlurbs.characterId))
    .where(and(eq(characters.id, characterId), eq(characters.ownerId, ownerId)))
    .orderBy(desc(characterAppearanceBlurbs.publishedAt), desc(characterAppearanceBlurbs.authoringRevision))
    .limit(1);
  return row ?? null;
}

export async function readCharacterAppearanceBlurb(ownerId: string, characterId: string) {
  const row = await readCharacterAppearanceState(ownerId, characterId);
  return row?.status === "ready" && row.blurb ? { fingerprint: row.fingerprint, blurb: row.blurb } : null;
}

type AppearanceJob = typeof characterAppearanceBlurbs.$inferSelect;
type Failure = NonNullable<AppearanceJob["failure"]>;

function identity(job: Pick<AppearanceJob, "characterId" | "fingerprint">) {
  return and(
    eq(characterAppearanceBlurbs.characterId, job.characterId),
    eq(characterAppearanceBlurbs.fingerprint, job.fingerprint),
  );
}

async function claimJob(): Promise<AppearanceJob | undefined> {
  return db().transaction(async (tx) => {
    const [next] = await tx.select().from(characterAppearanceBlurbs)
      .where(eq(characterAppearanceBlurbs.status, "queued"))
      .orderBy(asc(characterAppearanceBlurbs.publishedAt))
      .limit(1).for("update", { skipLocked: true });
    if (!next) return undefined;
    const [claimed] = await tx.update(characterAppearanceBlurbs)
      .set({ status: "running", startedAt: new Date() })
      .where(identity(next)).returning();
    return claimed;
  });
}

async function failJob(job: AppearanceJob, reason: Failure) {
  await db().update(characterAppearanceBlurbs).set({ status: "failed", failure: reason })
    .where(and(identity(job), eq(characterAppearanceBlurbs.status, "running")));
}

const approvedChoice = z.object({ choice: z.number().int().nonnegative() }).strict();
type SelectBlurb = (facts: ReturnType<typeof savedFacts>, choices: readonly string[]) => Promise<string | null>;

const chooseBlurb: SelectBlurb = async (facts, choices) => {
  const { value, degraded } = await generateCheckedBounded({
    schema: approvedChoice,
    modelId: APPEARANCE_MODEL_ID,
    system: [
      "Choose the most plain and natural at-a-glance character blurb from the supplied approved choices.",
      "Prefer grouping related facts into short sentences without editorializing. For example: Nora is of average height with a slight frame. She has light skin, an oval face, and almond-shaped blue eyes. Her straight brown hair falls loosely to her shoulders.",
      "Return the zero-based choice number as JSON. Do not return free-form prose, infer missing values, or add details.",
      UNTRUSTED_DATA_NOTICE,
    ].join("\n"),
    prompt: fenceUntrusted("appearance facts and approved choices", JSON.stringify({ facts, choices })),
    code: "character.appearance_blurb",
    disableReasoning: true,
    repair: false,
    maxRetries: 0,
    maxOutputTokens: 64,
    degradeSeverity: "warn",
  }, { timeoutMs: TIMEOUT_MS, timeoutCode: "character.appearance_blurb.timeout" });
  return !degraded && value ? choices[value.choice] ?? null : null;
};

async function processClaimed(job: AppearanceJob, select: SelectBlurb) {
  const prepared = await db().transaction(async (tx) => {
    const [source] = await tx.select({ ownerId: characters.ownerId, profile: characters.profile })
      .from(characters).where(eq(characters.id, job.characterId)).for("update");
    if (!source) return null;
    const facts = savedFacts(source.profile);
    const choices = appearanceBlurbCandidates(facts);
    if (appearanceBlurbFingerprint(facts) === job.fingerprint && choices.length) {
      return { ownerId: source.ownerId, facts, choices };
    }
    // Serialize with a concurrent Publish; no model call was attempted here.
    await tx.update(characterAppearanceBlurbs).set({ status: "failed", failure: "not_dispatched" })
      .where(and(identity(job), eq(characterAppearanceBlurbs.status, "running")));
    return null;
  });
  if (!prepared) return;
  const { ownerId, facts, choices } = prepared;
  if (!isDemoMode() && !(await consumeDailyBudget(ownerId, "provider_text_day")).allowed) {
    await failJob(job, "budget");
    return;
  }
  const answer = await select(facts, choices);
  if (!answer || !choices.includes(answer)) {
    await failJob(job, "provider");
    return;
  }
  await db().transaction(async (tx) => {
    const [current] = await tx.select({ profile: characters.profile }).from(characters)
      .where(and(eq(characters.id, job.characterId), eq(characters.ownerId, ownerId)))
      .for("update");
    if (!current) return;
    const currentFingerprint = appearanceBlurbFingerprint(savedFacts(current.profile));
    await tx.update(characterAppearanceBlurbs)
      .set(currentFingerprint === job.fingerprint
        ? { status: "ready", blurb: answer }
        : { status: "failed", failure: "stale_inputs" })
      .where(and(identity(job), eq(characterAppearanceBlurbs.status, "running")));
  });
}

export async function runQueuedAppearanceBlurbs(
  { limit = SWEEP_LIMIT, select = chooseBlurb }: { limit?: number; select?: SelectBlurb } = {},
): Promise<number> {
  // A dead runner might have sent the paid call. Expire instead of re-submitting.
  const cutoff = new Date(Date.now() - INTERRUPTED_AFTER_MS);
  const expired = await db().select({
    characterId: characterAppearanceBlurbs.characterId,
    fingerprint: characterAppearanceBlurbs.fingerprint,
  }).from(characterAppearanceBlurbs)
    .where(and(
      eq(characterAppearanceBlurbs.status, "running"),
      lt(characterAppearanceBlurbs.startedAt, cutoff),
    ))
    .limit(limit);
  for (const job of expired) {
    await db().update(characterAppearanceBlurbs).set({ status: "failed", failure: "interrupted" })
      .where(and(identity(job), eq(characterAppearanceBlurbs.status, "running"),
        lt(characterAppearanceBlurbs.startedAt, cutoff)));
  }
  let count = 0;
  for (; count < limit; count++) {
    const job = await claimJob();
    if (!job) break;
    try {
      await processClaimed(job, select);
    } catch {
      await failJob(job, "interrupted");
      log.warn("character.appearance_blurb", "appearance job failed after claim");
    }
  }
  return count;
}

// Bound parallel workers per process. Claims in Postgres also guard multi-machine
// startup. No polling in an idle deployment just to keep a database awake.
let active: Promise<void> | undefined;
let requested = false;
let expiryWake: ReturnType<typeof setTimeout> | undefined;

export function kickAppearanceBlurbs(): void {
  requested = true;
  if (active) return;
  active = (async () => {
    do {
      requested = false;
      if (await runQueuedAppearanceBlurbs() === SWEEP_LIMIT) requested = true;
    } while (requested);
    // A boot sweep may encounter a recently interrupted claim. Only arm an
    // expiry wake if a claim exists; an idle deployment never polls.
    const [oldest] = await db().select({ startedAt: characterAppearanceBlurbs.startedAt })
      .from(characterAppearanceBlurbs)
      .where(eq(characterAppearanceBlurbs.status, "running"))
      .orderBy(asc(characterAppearanceBlurbs.startedAt)).limit(1);
    if (expiryWake) clearTimeout(expiryWake);
    expiryWake = undefined;
    if (oldest?.startedAt) {
      expiryWake = setTimeout(kickAppearanceBlurbs, Math.max(10, oldest.startedAt.getTime() + INTERRUPTED_AFTER_MS - Date.now() + 10));
      expiryWake.unref();
    }
  })().catch(() => log.warn("character.appearance_blurb", "could not drain job queue"))
    .finally(() => {
      active = undefined;
      if (requested) kickAppearanceBlurbs();
    });
}
