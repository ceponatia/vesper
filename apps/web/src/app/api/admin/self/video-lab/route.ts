import { z } from "zod";
import { hostedVideoDraft } from "@/contracts/images/video-lab";
import { jsonError, jsonOk, readBody, withOwnerAdmin } from "@/server/api";
import {
  isHostedVideoAvailable, listHostedVideoRuns, recoverLegacyVideo, refreshHostedVideo, submitHostedVideo, VideoLabError,
} from "@/server/video-lab";

export const runtime = "nodejs";
const action = z.discriminatedUnion("action", [
  z.strictObject({ action: z.literal("submit"), id: z.uuid(), settings: hostedVideoDraft }),
  z.strictObject({ action: z.literal("refresh"), id: z.uuid() }),
  z.strictObject({ action: z.literal("recover_legacy"), id: z.uuid() }),
]);

export const GET = withOwnerAdmin(async (user, req) => {
  const cursor = z.uuid().optional().safeParse(req.nextUrl.searchParams.get("before") ?? undefined);
  if (!cursor.success) return jsonError("invalid_cursor", "Invalid video history cursor.", 400);
  const result = jsonOk({ available: isHostedVideoAvailable(), ...await listHostedVideoRuns(user.id, cursor.data) });
  result.headers.set("Cache-Control", "private, no-store");
  return result;
});

export const POST = withOwnerAdmin(async (user, req) => {
  const body = await readBody(req, action, { maxBytes: 16_384 });
  if (!body.ok) return body.response;
  try {
    const input = body.value;
    if (input.action === "recover_legacy") return jsonOk(await recoverLegacyVideo(user.id, input.id));
    const run = input.action === "submit"
      ? await submitHostedVideo(user.id, input.id, input.settings)
      : await refreshHostedVideo(user.id, input.id);
    const result = jsonOk({ run });
    result.headers.set("Cache-Control", "private, no-store");
    return result;
  } catch (error) {
    if (error instanceof VideoLabError) return jsonError(error.code, error.message, error.status);
    // No provider errors, keys, task tokens or signed URLs in user/log output.
    return jsonError("video_unconfirmed", "Video status could not be confirmed. Refresh the existing run before trying again.", 502);
  }
});
