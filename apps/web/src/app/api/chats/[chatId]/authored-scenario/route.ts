import { z } from "zod";
import { jsonError, jsonOk, readBody, withOwnedChat } from "@/server/api";
import { choosePlaytestAction, getPlaytest } from "@/server/engine";
import { loadOwnedChat, type OwnedChat } from "../../owned";

type Params = { chatId: string };
const actionSchema = z.object({ actionId: z.string().min(1).max(80) }).strict();

export const GET = withOwnedChat<Params, OwnedChat>(
  (user, { chatId }) => loadOwnedChat(chatId, user.id),
  async (user, { chat }) => {
    const run = await getPlaytest(user.id, chat.id);
    return run ? jsonOk(run) : jsonError("not_found", "scenario not found", 404);
  },
);

export const POST = withOwnedChat<Params, OwnedChat>(
  (user, { chatId }) => loadOwnedChat(chatId, user.id),
  async (user, { chat }, req) => {
    const body = await readBody(req, actionSchema);
    if (!body.ok) return body.response;
    const result = await choosePlaytestAction(user.id, chat.id, body.value.actionId);
    if (result.kind === "accepted") return jsonOk(result.run);
    if (result.kind === "busy") return jsonError("chat_busy", "Wait for the current conversation action to finish.", 409);
    if (result.kind === "unavailable") return jsonError("unavailable_action", "This choice is not available in this run.", 409);
    return jsonError("not_found", "scenario not found", 404);
  },
);
