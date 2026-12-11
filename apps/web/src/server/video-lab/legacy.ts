import { and, desc, eq, isNotNull, isNull, lt, or } from "drizzle-orm";
import { videoHistoryEntry, type RunpodMetrics, type VideoHistoryEntry } from "@/contracts/images/runpod";
import { videoFrameCount, videoSizeFor, type VideoSettings } from "@/contracts/images/video-lab";
import { db, runpodVideoRuns as runs } from "@/server/db";
import { VideoLabError } from "./error";
import { saveVideoFile } from "./output";
import { readVideoSpool, videoSpoolConfigured, videoSpoolRetentionMs } from "./legacy-spool";

const pageSize = 12;
export const videoPath = (id: string) => `runpod-${id}.mp4`;

export function videoReceiptMatches(settings: VideoSettings, metrics: RunpodMetrics) {
  const size = videoSizeFor(settings.seconds, settings.size);
  const video = metrics.video;
  return size !== undefined && video !== undefined &&
    video.width === size.width && video.height === size.height &&
    video.frames === videoFrameCount(settings.seconds) && video.fps === 24 &&
    (settings.seed === undefined || settings.seed === metrics.seeds[0]);
}

async function publishVideoRun(id: string, workerName: string, metrics: RunpodMetrics) {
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

async function videoRunForOperator(id: string, ownerId: string) {
  const [row] = await db().select().from(runs).where(and(eq(runs.id, id), eq(runs.ownerId, ownerId)));
  return row;
}

export async function pendingVideoRuns(ownerId: string, max = pageSize) {
  return db().select({ id: runs.id, settings: runs.settings, createdAt: runs.createdAt }).from(runs)
    .where(and(eq(runs.ownerId, ownerId), isNull(runs.savedAt)))
    .orderBy(desc(runs.createdAt)).limit(max);
}


export const canRecoverLegacyVideo = (createdAt: Date) =>
  videoSpoolConfigured() && Date.now() - createdAt.getTime() < videoSpoolRetentionMs;

export async function recoverLegacyVideo(ownerId: string, id: string) {
  const row = await videoRunForOperator(id, ownerId);
  if (!row) throw new VideoLabError("not_found", "Video run not found.", 404);
  const path = videoPath(id);
  if (!row.savedAt) {
    if (!canRecoverLegacyVideo(row.createdAt)) {
      throw new VideoLabError("legacy_video_expired", "This interrupted Runpod render has no configured recovery path.", 410);
    }
    const spool = await readVideoSpool(id);
    if (!videoReceiptMatches(row.settings, spool.metrics)) {
      throw new VideoLabError("video_invalid", "The recovery file does not match the recorded legacy settings.");
    }
    await saveVideoFile(path, spool.bytes);
    await publishVideoRun(id, row.workerName, spool.metrics);
  }
  return { path };
}
