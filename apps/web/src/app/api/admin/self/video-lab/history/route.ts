import { z } from "zod";
import { jsonError, jsonOk, withOwnerAdmin } from "@/server/api";
import { canRecoverLegacyVideo, listVideoHistory, pendingVideoRuns } from "@/server/video-lab";

export const runtime = "nodejs";

export const GET = withOwnerAdmin(async (user, req) => {
  const cursor = z.uuid().optional().safeParse(req.nextUrl.searchParams.get("before") ?? undefined);
  if (!cursor.success) return jsonError("invalid_cursor", "Invalid video history cursor.", 400);
  const history = await listVideoHistory(user.id, cursor.data);
  const pending = cursor.data ? [] : await pendingVideoRuns(user.id);
  const result = jsonOk({ ...history, pending: pending.map(({ id, settings, createdAt }) => ({
    id, prompt: settings.prompt, createdAt: createdAt.toISOString(), recoverable: canRecoverLegacyVideo(createdAt),
  })) });
  result.headers.set("Cache-Control", "private, no-store");
  return result;
});
