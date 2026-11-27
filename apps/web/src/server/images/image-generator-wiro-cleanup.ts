import { and, eq, notInArray, or, sql } from "drizzle-orm";
import { z } from "zod";
import { WIRO_IMAGE_MODELS, imageModelProvider } from "@vesper/image-system/catalog";
import { IMAGE_GENERATOR_LAYERIZE_MODEL, imageGeneratorLayerizeRunSchema } from "@/contracts/images/image-generator-layerize";
import { imageGeneratorRunOutputs } from "@/contracts/images/image-generator-outputs";
import { log } from "@/server/log";
import { deleteWiroTaskFiles, isWiroTaskTerminal } from "../ai";
import { db, imageGeneratorRuns } from "../db";
import { imageMeta, readImageBytes } from "./asset-storage";
import { ownedImageRow, readOwnedImageBytes } from "./owned-image-reads";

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

export function isWiroGeneratorRun(slug: string): boolean {
  return slug === IMAGE_GENERATOR_LAYERIZE_MODEL || imageModelProvider(slug) === "wiro";
}

function importedOutputs(run: Run): ReadonlyMap<string, readonly string[]> {
  if (run.status !== "succeeded") return new Map();
  if (run.modelSlug === IMAGE_GENERATOR_LAYERIZE_MODEL) {
    const parsed = imageGeneratorLayerizeRunSchema.safeParse(imageMeta(run.meta)["layerize"]);
    const manifest = parsed.success ? parsed.data.manifest : null;
    if (!manifest || manifest.baseImageId !== run.resultImageId) return new Map();
    return new Map([["1", [manifest.baseImageId, ...manifest.layers.map(({ imageId }) => imageId)]]]);
  }

  return new Map(
    imageGeneratorRunOutputs(imageMeta(run.meta)["outputs"]).flatMap((output) =>
      output.imageId !== null && output.failureCode === null ? [[String(output.index), [output.imageId]] as const] : [],
    ),
  );
}

export function wiroCleanupSummary(run: Run): { pending: number; held: number } | undefined {
  if (!isWiroGeneratorRun(run.modelSlug)) return undefined;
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
    notInArray(imageGeneratorRuns.modelSlug, [...WIRO_IMAGE_MODELS.map(({ slug }) => slug), IMAGE_GENERATOR_LAYERIZE_MODEL]),
    and(sql`${imageGeneratorRuns.status} <> 'running'`, sql`${taskMap} = '{}'::jsonb`),
  );
}

async function layerizeOutputIsComplete(run: Run, imageId: string): Promise<boolean> {
  const image = await ownedImageRow(imageId, run.ownerId);
  if (!image || image.status !== "ready" || image.kind !== "generator_output" ||
      imageMeta(image.meta)["imageGeneratorRunId"] !== run.id || image.bytes <= 0) return false;
  const bytes = await readImageBytes(image);
  return bytes?.byteLength === image.bytes;
}

/**
 * Only the run's committed ready outputs make a task eligible. Repeated calls
 * may overlap because Wiro's deletion endpoint is idempotent. A rejected or
 * ambiguous response leaves the private token available to the next retry.
 */
export async function retryWiroGeneratorCleanup(runId: string, ownerId: string): Promise<void> {
  try {
    const [run] = await db().select().from(imageGeneratorRuns).where(owned(runId, ownerId)).limit(1);
    if (!run || !isWiroGeneratorRun(run.modelSlug) || run.status !== "succeeded") return;

    const imported = importedOutputs(run);
    for (const [index, token] of Object.entries(privateTasks(run.meta))) {
      const imageIds = imported.get(index);
      if (!imageIds) continue;
      let complete = true;
      for (const imageId of imageIds) {
        const installed = run.modelSlug === IMAGE_GENERATOR_LAYERIZE_MODEL
          ? await layerizeOutputIsComplete(run, imageId)
          : (await readOwnedImageBytes(imageId, ownerId)) !== null;
        if (!installed) {
          complete = false;
          break;
        }
      }
      if (!complete) {
        log.warn("images", "Wiro files retained because an imported image could not be read", { runId, index });
        continue;
      }
      if (!(await deleteWiroTaskFiles(token))) {
        log.warn("images", "Wiro task file deletion is still pending", { runId, index });
        continue;
      }
      await db()
        .update(imageGeneratorRuns)
        .set({ meta: sql`jsonb_set(${imageGeneratorRuns.meta}, '{wiroTasks}', ${taskMap} - ${index}::text)` })
        .where(and(owned(runId, ownerId), sql`${taskMap} ->> ${index}::text = ${token}`));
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
    if (run.status !== "failed" || !isWiroGeneratorRun(run.modelSlug)) return "ineligible";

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
