import { and, desc, eq, isNotNull, isNull, lt, gte, or } from "drizzle-orm";
import { videoHistoryEntry, type RunpodMetrics, type VideoHistoryEntry } from "@/contracts/images/runpod";
import { videoFrameCount, videoSizeFor, type VideoMediaDigests, type VideoSettings } from "@/contracts/images/video-lab";
import { db, runpodVideoRuns as runs } from "@/server/db";
import { RunpodError } from "./provider";
import { videoSpoolRetentionMs } from "./video-spool";

const pageSize = 12;
export const videoPath = (id: string) => `runpod-${id}.mp4`;

export async function reserveVideoRun(id: string, ownerId: string, workerName: string,
  settings: VideoSettings, mediaDigests: VideoMediaDigests) {
  const [row] = await db().insert(runs).values({ id, ownerId, workerName, settings, mediaDigests })
    .onConflictDoNothing().returning({ id: runs.id });
  if (!row) throw new RunpodError("duplicate_video_job", "This video was already submitted. Refresh the status.", 409);
}

export async function discardRefusedVideoRun(id: string, workerName: string) {
  await db().delete(runs).where(and(eq(runs.id, id), eq(runs.workerName, workerName), isNull(runs.savedAt)));
}

export async function videoRunForWorker(id: string, workerName: string) {
  const [row] = await db().select({ settings: runs.settings }).from(runs)
    .where(and(eq(runs.id, id), eq(runs.workerName, workerName)));
  return row;
}

export function videoReceiptMatches(settings: VideoSettings, metrics: RunpodMetrics) {
  const size = videoSizeFor(settings.seconds, settings.size);
  const video = metrics.video;
  return size !== undefined && video !== undefined &&
    video.width === size.width && video.height === size.height &&
    video.frames === videoFrameCount(settings.seconds) && video.fps === 24 &&
    (settings.seed === undefined || settings.seed === metrics.seeds[0]);
}

export async function publishVideoRun(id: string, workerName: string, metrics: RunpodMetrics) {
  // Concurrent imports are already guarded by the existing Files byte hash.
  // First durable publisher wins; a retry will not reorder history.
  await db().update(runs).set({ metrics, savedAt: new Date() })
    .where(and(eq(runs.id, id), eq(runs.workerName, workerName), isNull(runs.savedAt)));
}

export async function listVideoHistory(ownerId: string, before?: string) {
  let cursor: { id: string; savedAt: Date } | undefined;
  if (before) {
    const [row] = await db().select({ id: runs.id, savedAt: runs.savedAt }).from(runs)
      .where(and(eq(runs.ownerId, ownerId), eq(runs.id, before)));
    if (!row?.savedAt) return { clips: [], nextCursor: null };
    cursor = { id: row.id, savedAt: row.savedAt };
  }
  const rows = await db().select().from(runs)
    .where(and(eq(runs.ownerId, ownerId), isNotNull(runs.savedAt), cursor
      ? or(lt(runs.savedAt, cursor.savedAt), and(eq(runs.savedAt, cursor.savedAt), lt(runs.id, cursor.id)))
      : undefined))
    .orderBy(desc(runs.savedAt), desc(runs.id)).limit(pageSize + 1);
  const clips: VideoHistoryEntry[] = [];
  for (const row of rows.slice(0, pageSize)) {
    // A malformed legacy row must not hide the rest of the library.
    const entry = videoHistoryEntry.safeParse({
      id: row.id, outputPath: videoPath(row.id), metrics: row.metrics, mediaDigests: row.mediaDigests,
      savedAt: row.savedAt?.toISOString(), settings: { ...row.settings, seed: row.metrics?.seeds[0] },
    });
    if (entry.success) clips.push(entry.data);
  }
  return { clips, nextCursor: rows.length > pageSize ? rows[pageSize - 1]?.id ?? null : null };
}

export async function videoRunForOperator(id: string, ownerId: string) {
  const [row] = await db().select().from(runs).where(and(eq(runs.id, id), eq(runs.ownerId, ownerId)));
  return row;
}

export async function pendingVideoRuns(ownerId: string, since = new Date(Date.now() - videoSpoolRetentionMs), max = pageSize) {
  return db().select({ id: runs.id, settings: runs.settings, createdAt: runs.createdAt }).from(runs)
    .where(and(eq(runs.ownerId, ownerId), isNull(runs.savedAt), gte(runs.createdAt, since)))
    .orderBy(desc(runs.createdAt)).limit(max);
}
