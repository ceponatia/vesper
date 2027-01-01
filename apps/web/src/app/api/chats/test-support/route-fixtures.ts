import { eq } from "drizzle-orm";
import type { NextRequest } from "next/server";
import { characterChatMessages, db } from "@/server/db";
import { apiRequest, expectJson, routeCtx } from "@/server/test-support";
import { POST as chatsCreate } from "../route";

export const ctx = (chatId: string) => routeCtx({ chatId });

export const msgCtx = (chatId: string, messageId: string) => routeCtx({ chatId, messageId });

export const createReq = (body: unknown): NextRequest => apiRequest("/api/chats", { body });

export const postReq = (chatId: string, body: unknown): NextRequest => apiRequest(`/api/chats/${chatId}`, { body });

export const getReq = (chatId: string): NextRequest => apiRequest(`/api/chats/${chatId}`);

export const delReq = (chatId: string): NextRequest => apiRequest(`/api/chats/${chatId}`, { method: "DELETE" });

export const patchMsgReq = (chatId: string, messageId: string, body: unknown): NextRequest =>
  apiRequest(`/api/chats/${chatId}/messages/${messageId}`, { method: "PATCH", body });

export const delMsgReq = (chatId: string, messageId: string): NextRequest =>
  apiRequest(`/api/chats/${chatId}/messages/${messageId}`, { method: "DELETE" });

export const stateReq = (chatId: string, body: unknown, characterId?: string): NextRequest =>
  apiRequest(`/api/chats/${chatId}/state`, {
    method: "PATCH",
    body,
    ...(characterId === undefined ? {} : { query: { characterId } }),
  });

/** Create a conversation through the real POST /api/chats handler (the D7 memory choice). */
export async function createChat(characterId: string, memory: "shared" | "fresh" = "fresh"): Promise<{ id: string; memoryGroupId: string }> {
  const res = await chatsCreate(createReq({ characterIds: [characterId], memory }), routeCtx());
  return expectJson<{ id: string; memoryGroupId: string }>(res, 201);
}

export async function insertMessage(
  chatId: string,
  role: "user" | "assistant",
  content: string,
  // Explicit when the test depends on transcript ORDER: ids are cuid2 (unsortable),
  // so two rows sharing a created_at would order arbitrarily.
  createdAt?: Date,
): Promise<string> {
  const [row] = await db()
    .insert(characterChatMessages)
    .values({ chatId, role, content, ...(createdAt ? { createdAt } : {}) })
    .returning({ id: characterChatMessages.id });
  if (!row) throw new Error("failed to seed chat message");
  return row.id;
}

export async function rows(chatId: string) {
  return db()
    .select({
      role: characterChatMessages.role,
      content: characterChatMessages.content,
      speakerCharacterId: characterChatMessages.speakerCharacterId,
    })
    .from(characterChatMessages)
    .where(eq(characterChatMessages.chatId, chatId))
    .orderBy(characterChatMessages.createdAt);
}

/** All rows as {id, role, content}, ordered by (createdAt, id) — the transcript's own order (for byte-identical comparisons). */
export async function fullRows(chatId: string): Promise<{ id: string; role: string; content: string }[]> {
  return db()
    .select({ id: characterChatMessages.id, role: characterChatMessages.role, content: characterChatMessages.content })
    .from(characterChatMessages)
    .where(eq(characterChatMessages.chatId, chatId))
    .orderBy(characterChatMessages.createdAt, characterChatMessages.id);
}
