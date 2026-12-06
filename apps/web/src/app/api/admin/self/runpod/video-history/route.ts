import { z } from "zod";
import { jsonError, jsonOk, withOwnerAdmin } from "@/server/api";
import { listVideoHistory } from "@/server/runpod/video-history";

export const runtime = "nodejs";

export const GET = withOwnerAdmin(async (user, req) => {
  if (process.env.VESPER_RUNPOD_OWNER_ID !== user.id) return jsonError("not_found", "not found", 404);
  const cursor = z.uuid().optional().safeParse(req.nextUrl.searchParams.get("before") ?? undefined);
  if (!cursor.success) return jsonError("invalid_cursor", "Invalid video history cursor.", 400);
  const result = jsonOk(await listVideoHistory(user.id, cursor.data));
  result.headers.set("Cache-Control", "private, no-store");
  return result;
});
