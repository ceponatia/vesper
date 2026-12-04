import { z } from "zod";
import { jsonError, jsonOk, readBody, withOwnerAdmin } from "@/server/api";
import { choosePlaytestAction, getPlaytest, playtestsEnabled } from "@/server/engine";

type Params = { chatId: string };
const actionSchema = z.object({ actionId: z.string().min(1).max(80) }).strict();

export const GET = withOwnerAdmin<Params>(async (user, _req, { params }) => {
  if (!playtestsEnabled()) return jsonError("not_found", "not found", 404);
  const { chatId } = await params;
  const run = await getPlaytest(user.id, chatId);
  return run ? jsonOk(run) : jsonError("not_found", "playtest not found", 404);
});

export const POST = withOwnerAdmin<Params>(async (user, req, { params }) => {
  if (!playtestsEnabled()) return jsonError("not_found", "not found", 404);
  const body = await readBody(req, actionSchema);
  if (!body.ok) return body.response;
  const { chatId } = await params;
  const result = await choosePlaytestAction(user.id, chatId, body.value.actionId);
  if (result.kind === "accepted") return jsonOk(result.run);
  if (result.kind === "busy") return jsonError("chat_busy", "Wait for the current conversation action to finish.", 409);
  if (result.kind === "unavailable") return jsonError("unavailable_action", "This choice is not available in this run.", 409);
  return jsonError("not_found", "playtest not found", 404);
});
