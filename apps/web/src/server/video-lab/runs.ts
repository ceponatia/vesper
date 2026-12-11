import { and, desc, eq, isNull, or, lt } from "drizzle-orm";
import { type HostedVideoDraft, type HostedVideoRun, type VideoMediaDigests, videoRole } from "@/contracts/images/video-lab";
import { db, hostedVideoRuns as runs } from "@/server/db";
import { VideoLabError } from "./error";
import { saveVideoFile, sha256, videoFileMatches } from "./output";
import { readVideoSource } from "./references";
import { wiroVideo, type VideoFrames } from "./wiro";

type Run = typeof runs.$inferSelect;
const provider = wiroVideo;
export const isHostedVideoAvailable = () => provider.available();
export const hostedVideoPath = (id: string) => `video-${id}.mp4`;
const pageSize = 12;

function summary(row: Run): HostedVideoRun {
  const abandoned = row.status === "submitting" && Date.now() - row.createdAt.getTime() > 60_000;
  return {
    id: row.id, settings: row.settings, provider: row.provider, model: row.model,
    status: abandoned ? "submission_unknown" : row.status,
    cleanup: row.status !== "saved" ? "not_ready" : row.cleanedAt ? "complete" : "pending",
    message: abandoned ? "The submit receipt was not recorded. Do not retry the render blindly." : row.message,
    createdAt: row.createdAt.toISOString(), savedAt: row.savedAt?.toISOString() ?? null,
  };
}

function owned(ownerId: string, id: string) {
  return and(eq(runs.ownerId, ownerId), eq(runs.id, id));
}

async function find(ownerId: string, id: string) {
  return (await db().select().from(runs).where(owned(ownerId, id)))[0];
}

export async function listHostedVideoRuns(ownerId: string, before?: string) {
  const cursor = before ? await find(ownerId, before) : undefined;
  if (before && !cursor) return { runs: [], nextCursor: null };
  const rows = await db().select().from(runs).where(and(eq(runs.ownerId, ownerId), cursor
    ? or(lt(runs.createdAt, cursor.createdAt), and(eq(runs.createdAt, cursor.createdAt), lt(runs.id, cursor.id)))
    : undefined)).orderBy(desc(runs.createdAt), desc(runs.id)).limit(pageSize + 1);
  return { runs: rows.slice(0, pageSize).map(summary), nextCursor: rows.length > pageSize ? rows[pageSize - 1]?.id ?? null : null };
}

export async function submitHostedVideo(ownerId: string, id: string, settings: HostedVideoDraft) {
  const existing = await find(ownerId, id);
  if (existing) return summary(existing);
  if (!provider.available()) throw new VideoLabError("video_not_configured", "Hosted video is not configured.", 503);
  const mediaDigests: VideoMediaDigests = {};
  const frames: VideoFrames = {};
  for (const role of videoRole.options) {
    const source = settings.media[role];
    if (!source) continue;
    const bytes = await readVideoSource(source, ownerId);
    frames[role] = bytes;
    mediaDigests[role] = sha256(bytes);
  }
  // Reserve before spend; concurrent retries of the same ID can never submit again.
  const [reservation] = await db().insert(runs).values({
    id, ownerId, settings, mediaDigests, provider: provider.provider, model: provider.model, status: "submitting",
    createdAt: new Date(), // Match the millisecond precision of history cursors.
  }).onConflictDoNothing().returning();
  if (!reservation) {
    const concurrent = await find(ownerId, id);
    if (concurrent) return summary(concurrent);
    throw new VideoLabError("video_id_conflict", "Use a new run ID.", 409);
  }
  const receipt = await provider.submit(settings, frames);
  const [updated] = await db().update(runs).set(receipt ? {
    status: "pending", taskId: receipt.taskid, taskToken: receipt.socketaccesstoken,
  } : {
    status: "submission_unknown", message: "The provider did not confirm submission. Check the provider before trying another render.",
  }).where(owned(ownerId, id)).returning();
  return summary(updated ?? reservation);
}

export async function refreshHostedVideo(ownerId: string, id: string) {
  const row = await find(ownerId, id);
  if (!row) throw new VideoLabError("not_found", "Video run not found.", 404);
  // Don't reinterpret old receipts as the current model if the recipe changes.
  if (row.provider !== provider.provider || row.model !== provider.model || !row.taskId || !row.taskToken) return summary(row);
  const token = row.taskToken;
  let current = row;
  if (row.status === "pending") {
    const result = await provider.poll(row.taskId, token);
    if (result.state === "pending") return summary(row);
    if (result.state === "unconfirmed" || result.state === "unavailable") {
      return { ...summary(row), message: "The original task or its video could not be verified. Check again without re-rendering." };
    }
    if (result.state === "failed") {
      const [failed] = await db().update(runs).set({ status: "failed", message: "The provider did not complete the video." })
        .where(and(owned(ownerId, id), eq(runs.status, "pending"))).returning();
      return summary(failed ?? await find(ownerId, id) ?? row);
    }
    await saveVideoFile(hostedVideoPath(id), result.bytes);
    const [saved] = await db().update(runs).set({
      status: "saved", savedAt: new Date(), outputSha256: sha256(result.bytes), message: null,
    }).where(and(owned(ownerId, id), eq(runs.status, "pending"))).returning();
    current = saved ?? await find(ownerId, id) ?? row;
  }
  // Do not delete upstream if durable verification, persistence or a later
  // read of the saved copy fails. A cleanup retry only checks the saved bytes.
  if (current.status === "saved" && !current.cleanedAt && current.outputSha256 &&
    await videoFileMatches(hostedVideoPath(id), null, current.outputSha256)) {
    if (await provider.cleanup(token)) {
      const [cleaned] = await db().update(runs).set({ cleanedAt: new Date(), taskToken: null })
        .where(and(owned(ownerId, id), isNull(runs.cleanedAt))).returning();
      current = cleaned ?? await find(ownerId, id) ?? current;
    }
  }
  return summary(current);
}
