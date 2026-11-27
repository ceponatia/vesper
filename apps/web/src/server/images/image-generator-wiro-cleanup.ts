import { and, eq, notInArray, or, sql } from "drizzle-orm";
import { z } from "zod";
import { WIRO_IMAGE_MODELS, imageModelProvider } from "@vesper/image-system/catalog";
import { imageGeneratorRunOutputs } from "@/contracts/images/image-generator-outputs";
import { log } from "@/server/log";
import { deleteWiroTaskFiles, isWiroTaskTerminal } from "../ai";
import { db, imageGeneratorRuns } from "../db";
import { imageMeta } from "./asset-storage";
import { readOwnedImageBytes } from "./owned-image-reads";

type Run = typeof imageGeneratorRuns.$inferSelect;
const taskTokens = z.record(z.string().regex(/^[1-9]\d*$/), z.string().min(1).max(1024));
const taskMap = sql`coalesce(${imageGeneratorRuns.meta} -> 'wiroTasks', '{}'::jsonb)`;

function privateTasks(meta: unknown): Record<string, string> {
  const raw = imageMeta(meta)["wiroTasks"];
  if (raw === undefined) return {};
  const parsed = taskTokens.safeParse(raw);
  if (!parsed.success) {
    log.warn("images", "A Wiro task cleanup record could not be read");
    return {};
  }
  return parsed.data;
}

function importedOutputs(run: Pick<Run, "meta" | "status">): ReadonlyMap<string, string> {
  if (run.status !== "succeeded") return new Map();
  return new Map(
    imageGeneratorRunOutputs(imageMeta(run.meta)["outputs"]).flatMap((output) =>
      output.imageId !== null && output.failureCode === null ? [[String(output.index), output.imageId] as const] : [],
    ),
  );
}

export function wiroCleanupSummary(run: Run): { pending: number; held: number } | undefined {
  if (imageModelProvider(run.modelSlug) !== "wiro") return undefined;
  const indexes = Object.keys(privateTasks(run.meta));
  const imported = importedOutputs(run);
  const pending = indexes.filter((index) => imported.has(index)).length;
  return { pending, held: indexes.length - pending };
}

const owned = (runId: string, ownerId: string) =>
  and(eq(imageGeneratorRuns.id, runId), eq(imageGeneratorRuns.ownerId, ownerId));

/** Write only the private map. Settling merges into the current database meta. */
export async function recordWiroTask(run: Run, index: number, token: string): Promise<boolean> {
  try {
    const task = JSON.stringify({ [String(index)]: token });
    const [updated] = await db()
      .update(imageGeneratorRuns)
      .set({ meta: sql`jsonb_set(${imageGeneratorRuns.meta}, '{wiroTasks}', ${taskMap} || ${task}::jsonb)` })
      .where(and(owned(run.id, run.ownerId), eq(imageGeneratorRuns.status, "running")))
      .returning({ id: imageGeneratorRuns.id });
    return updated !== undefined;
  } catch {
    // The database error can contain bound values. Keep it out of diagnostics.
    log.error("images", "Vesper could not record a Wiro task", { runId: run.id, index });
    return false;
  }
}

/** No Wiro task receipt should disappear when an operator deletes run history. */
export function generatorRunDeletable() {
  return or(
    notInArray(imageGeneratorRuns.modelSlug, WIRO_IMAGE_MODELS.map(({ slug }) => slug)),
    and(sql`${imageGeneratorRuns.status} <> 'running'`, sql`${taskMap} = '{}'::jsonb`),
  );
}

/**
 * Only the run's committed ready outputs make a task eligible. Repeated calls
 * may overlap because Wiro's deletion endpoint is idempotent. A rejected or
 * ambiguous response leaves the private token available to the next retry.
 */
export async function retryWiroGeneratorCleanup(runId: string, ownerId: string): Promise<void> {
  try {
    const [run] = await db().select().from(imageGeneratorRuns).where(owned(runId, ownerId)).limit(1);
    if (!run || imageModelProvider(run.modelSlug) !== "wiro" || run.status !== "succeeded") return;

    const imported = importedOutputs(run);
    for (const [index, token] of Object.entries(privateTasks(run.meta))) {
      const imageId = imported.get(index);
      if (imageId === undefined) continue;
      if (!(await readOwnedImageBytes(imageId, ownerId))) {
        log.warn("images", "Wiro files retained because the imported image could not be read", { runId, index });
        continue;
      }
      if (!(await deleteWiroTaskFiles(token))) {
        log.warn("images", "Wiro task file deletion is still pending", { runId, index });
        continue;
      }
      await db()
        .update(imageGeneratorRuns)
        .set({ meta: sql`jsonb_set(${imageGeneratorRuns.meta}, '{wiroTasks}', ${taskMap} - ${index}::text)` })
        .where(owned(runId, ownerId));
    }
  } catch {
    log.warn("images", "Wiro task cleanup could not be completed", { runId });
  }
}

type DiscardResult = "discarded" | "not_found" | "ineligible" | "unconfirmed";

/** Keep the original receipts until the guarded history delete commits. */
export async function discardFailedWiroGeneratorRun(runId: string, ownerId: string): Promise<DiscardResult> {
  try {
    const [run] = await db().select().from(imageGeneratorRuns).where(owned(runId, ownerId)).limit(1);
    if (!run) return "not_found";
    if (run.status !== "failed" || imageModelProvider(run.modelSlug) !== "wiro") return "ineligible";

    const tasks = privateTasks(run.meta);
    const tokens = [...new Set(Object.values(tasks))];
    if (tokens.length === 0) return "ineligible";

    const acknowledged = await Promise.all(tokens.map(async (token) =>
      (await isWiroTaskTerminal(token)) && (await deleteWiroTaskFiles(token)),
    ));
    if (acknowledged.some((confirmed) => !confirmed)) {
      log.warn("images", "Wiro has not confirmed cleanup for every discarded task", { runId });
      return "unconfirmed";
    }

    // A failed Wiro run cannot be claimed again; Duplicate creates a new row.
    // No lock spans provider I/O. Compare the receipts so only the history
    // covered by these acknowledgements can disappear. Concurrent discards
    // can repeat the idempotent provider call.
    const [deleted] = await db()
      .delete(imageGeneratorRuns)
      .where(and(
        owned(runId, ownerId),
        eq(imageGeneratorRuns.status, "failed"),
        eq(imageGeneratorRuns.modelSlug, run.modelSlug),
        sql`${taskMap} = ${JSON.stringify(tasks)}::jsonb`,
      ))
      .returning({ id: imageGeneratorRuns.id });
    return deleted ? "discarded" : "unconfirmed";
  } catch {
    // Provider and database errors can contain private receipt data.
    log.warn("images", "Failed Wiro run discard could not be completed", { runId });
    return "unconfirmed";
  }
}
