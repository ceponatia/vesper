import { and, eq } from "drizzle-orm";
import { applyWorldCharacterImportSchema } from "@/contracts/world/character-import";
import { jsonError, jsonOk, readBody, withAuthorizedResource } from "@/server/api";
import type { CurrentUser } from "@/server/auth";
import { characterChats, db } from "@/server/db";
import { applyWorldCharacterImport, previewWorldCharacterImport, worldChatCondition } from "@/server/engine";

type Params = { chatId: string };

async function findOwnedWorldChat(user: CurrentUser, { chatId }: Params) {
  const [chat] = await db()
    .select({ id: characterChats.id })
    .from(characterChats)
    .where(and(
      eq(characterChats.id, chatId),
      eq(characterChats.ownerId, user.id),
      worldChatCondition,
    ));
  return chat ?? null;
}

export const GET = withAuthorizedResource("world", findOwnedWorldChat, async (user, chat, req) => {
  const actorId = req.nextUrl.searchParams.get("actorId");
  if (actorId !== null && (!actorId || actorId.length > 256)) {
    return jsonError("invalid_actor", "Choose a character in this world.", 400);
  }
  const preview = await previewWorldCharacterImport({
    chatId: chat.id,
    ownerId: user.id,
    ...(actorId === null ? {} : { actorId }),
  });
  if (!preview) return jsonError("not_found", "Character not found in this world.", 404);
  return jsonOk(preview);
});

export const POST = withAuthorizedResource("world", findOwnedWorldChat, async (user, chat, req) => {
  const body = await readBody(req, applyWorldCharacterImportSchema);
  if (!body.ok) return body.response;

  // The service authorizes the exact actor and source again inside the write transaction.
  const result = await applyWorldCharacterImport({ ...body.value, chatId: chat.id, ownerId: user.id });
  switch (result.status) {
    case "applied":
    case "replayed":
      return jsonOk(result);
    case "not_found":
      return jsonError("not_found", "Character not found in this world.", 404);
    case "stale":
      return jsonError("world_import_stale", "The character changed since this preview. Review the latest differences.", 409);
    case "mismatch":
      return jsonError("world_import_mismatch", "These selections do not match this import. Review the latest differences.", 409);
    case "unavailable":
      return jsonError("world_import_unavailable", "This character's Library source or world copy is unavailable.", 409);
  }
});
