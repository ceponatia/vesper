import { and, eq } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import { newId } from "@/lib/ids";
import { characterChatMessages, db, imageReferences, images } from "@/server/db";
import { persistAssistantReply } from "@/server/engine";
import { apiRequest, canonicalImageRow, expectJson, type TestAuthState } from "@/server/test-support";
import { DELETE as chatDelete, GET as chatGet } from "../[chatId]/route";
import { DELETE as msgDelete, PATCH as msgPatch } from "../[chatId]/messages/[messageId]/route";
import { GET as sceneList } from "../[chatId]/scene/route";
import { ctx, msgCtx, getReq, delReq, patchMsgReq, delMsgReq, createChat, insertMessage, rows, fullRows } from "./route-fixtures";

export function registerChatTranscriptCases({ ready, authState, ids }: {
  ready: boolean;
  authState: TestAuthState;
  ids: Readonly<{ character: string; chat: string; otherChat: string }>;
}): void {
  describe.runIf(ready)("GET /api/chats/:chatId — transcript pagination", () => {
    interface Page {
      messages: { id: string; content: string }[];
      hasMore: boolean;
      nextBefore: string | null;
    }
    const getPage = async (chatId: string, before?: string): Promise<Page> => {
      const res = await chatGet(
        apiRequest(`/api/chats/${chatId}`, { ...(before === undefined ? {} : { query: { before } }) }),
        ctx(chatId),
      );
      return expectJson<Page>(res, 200);
    };

    it("pages the whole history via ?before with no gaps or duplicates, ties included", async () => {
      const chat = await createChat(ids.character);
      // 250 rows, mostly 1s apart — except a same-millisecond cluster (rows
      // 100–104) so the (createdAt, id) tiebreak is exercised across a boundary.
      const base = Date.now() - 400_000;
      const values = Array.from({ length: 250 }, (_, i) => ({
        chatId: chat.id,
        role: (i % 2 === 0 ? "user" : "assistant") as "user" | "assistant",
        content: `line-${i}`,
        createdAt: new Date(base + (i >= 100 && i < 105 ? 100_000 : i * 1000)),
      }));
      await db().insert(characterChatMessages).values(values);

      const first = await getPage(chat.id);
      expect(first.messages).toHaveLength(100); // CHAT_PAGE_SIZE
      expect(first.hasMore).toBe(true);
      expect(first.nextBefore).toBe(first.messages[0]?.id); // cursor = oldest returned row

      const second = await getPage(chat.id, first.nextBefore ?? undefined);
      expect(second.messages).toHaveLength(100);
      expect(second.hasMore).toBe(true);

      const third = await getPage(chat.id, second.nextBefore ?? undefined);
      expect(third.messages).toHaveLength(50);
      expect(third.hasMore).toBe(false);
      expect(third.nextBefore).toBeNull();

      // Reassembled pages are exactly the transcript in its own (createdAt, id) order.
      const reassembled = [...third.messages, ...second.messages, ...first.messages];
      const persisted = await fullRows(chat.id);
      expect(reassembled.map((m) => m.id)).toEqual(persisted.map((m) => m.id));
      expect(new Set(reassembled.map((m) => m.id)).size).toBe(250);

      await chatDelete(delReq(chat.id), ctx(chat.id));
    });

    it("400s on a cursor that is not a message of this chat", async () => {
      const chat = await createChat(ids.character);
      const foreign = await insertMessage(ids.chat, "user", "someone else's line");
      const bad = await chatGet(apiRequest(`/api/chats/${chat.id}`, { query: { before: foreign } }), ctx(chat.id));
      expect(bad.status).toBe(400);
      const nonsense = await chatGet(apiRequest(`/api/chats/${chat.id}`, { query: { before: "nope" } }), ctx(chat.id));
      expect(nonsense.status).toBe(400);
      await chatDelete(delReq(chat.id), ctx(chat.id));
    });
  });

  describe.runIf(ready)("GET + DELETE /api/chats/:chatId", () => {
    it("returns the transcript oldest-first with the chat + character envelope, then hard-deletes", async () => {
      const chat = await createChat(ids.character);
      await insertMessage(chat.id, "user", "first line");
      await insertMessage(chat.id, "assistant", "second line");

      const got = await expectJson<{
        messages: { role: string; content: string }[];
        chat: { id: string };
        character: { id: string; name: string };
      }>(await chatGet(getReq(chat.id), ctx(chat.id)));
      expect(got.messages.length).toBeGreaterThanOrEqual(2);
      expect(got.messages[0]?.role).toBe("user");
      expect(got.chat.id).toBe(chat.id);
      expect(got.character).toEqual({ id: ids.character, name: "Mara", avatarImageId: null, chatModel: "" });

      const del = await chatDelete(delReq(chat.id), ctx(chat.id));
      expect(del.status).toBe(200);
      expect(await rows(chat.id)).toEqual([]); // transcript cascaded with the chat row
      const gone = await chatGet(getReq(chat.id), ctx(chat.id));
      expect(gone.status).toBe(404); // the conversation itself is gone
    });

    it("scrubs surviving scene-image prompts so deleted chat context isn't shown", async () => {
      // A chat scene's prompt embeds recent chat lines; the asset must survive a
      // delete, but its chat-derived prompt must not (gallery enlarge shows it).
      const chat = await createChat(ids.character);
      await db().insert(images).values(
        canonicalImageRow({
          ownerId: authState.user.id,
          kind: "scene" as const,
          entityKind: "character" as const,
          entityId: ids.character,
          prompt: "Mara leans close, whispering the secret she just told you.",
        }),
      );

      const del = await chatDelete(delReq(chat.id), ctx(chat.id));
      expect(del.status).toBe(200);

      const [scene] = await db()
        .select({ id: images.id, prompt: images.prompt })
        .from(images)
        .where(and(eq(images.ownerId, authState.user.id), eq(images.entityId, ids.character), eq(images.kind, "scene")));
      expect(scene).toBeDefined(); // asset itself survives the delete
      expect(scene?.prompt).toBe(""); // but its chat-derived prompt is blanked
    });

    it("chat-keyed scenes scrub per conversation — a sibling chat's scenes keep their prompts (slice 9)", async () => {
      const chatA = await createChat(ids.character);
      const chatB = await createChat(ids.character);
      const [sceneA] = await db()
        .insert(images)
        .values(
          canonicalImageRow({
            ownerId: authState.user.id,
            kind: "scene" as const,
            entityKind: "character" as const,
            entityId: ids.character,
            chatId: chatA.id,
            anchorMessageId: "anchor-a",
            prompt: "Chat A's secret moment.",
          }),
        )
        .returning();
      const [sceneB] = await db()
        .insert(images)
        .values(
          canonicalImageRow({
            ownerId: authState.user.id,
            kind: "scene" as const,
            entityKind: "character" as const,
            entityId: ids.character,
            chatId: chatB.id,
            anchorMessageId: "anchor-b",
            prompt: "Chat B's secret moment.",
          }),
        )
        .returning();

      if (!sceneA || !sceneB) throw new Error("failed to seed sibling chat scenes");

      const del = await chatDelete(delReq(chatA.id), ctx(chatA.id));
      expect(del.status).toBe(200);

      const [a] = await db().select({ prompt: images.prompt, chatId: images.chatId }).from(images).where(eq(images.id, sceneA.id));
      const [b] = await db().select({ prompt: images.prompt, chatId: images.chatId }).from(images).where(eq(images.id, sceneB.id));
      expect(a?.prompt).toBe(""); // A's scene scrubbed…
      expect(a?.chatId).toBeNull(); // …and its FK SET NULL by the chat delete (asset survives)
      expect(b?.prompt).toBe("Chat B's secret moment."); // the sibling conversation is untouched
      await chatDelete(delReq(chatB.id), ctx(chatB.id));
    });

    it("scene list is scoped to the conversation — sibling and un-chat-keyed scenes never leak in", async () => {
      const chatA = await createChat(ids.character);
      const chatB = await createChat(ids.character);
      const seed = (chatId: string | null) =>
        db()
          .insert(images)
          .values(
            canonicalImageRow({
              ownerId: authState.user.id,
              kind: "scene" as const,
              entityKind: "character" as const,
              entityId: ids.character,
              chatId,
              prompt: "moment",
            }),
          )
          .returning({ id: images.id });
      const [[sceneA], [sceneB]] = await Promise.all([
        seed(chatA.id),
        seed(chatB.id),
        seed(null), // gallery-only; must not surface in any chat
      ]);

      if (!sceneA || !sceneB) throw new Error("failed to seed sibling chat scenes");

      // A selfie's sender is named from its own cast (#436): a non-primary sender
      // ("Bea") is filed under the primary character but recorded in image_references.
      await db()
        .insert(imageReferences)
        .values({ sceneImageId: sceneA.id, kind: "character", entityId: "char-bea", name: "Bea", source: "generated" });

      const res = await sceneList(getReq(chatA.id), ctx(chatA.id));
      const { scenes } = await expectJson<{ scenes: { id: string; references: unknown[] }[] }>(res, 200);
      expect(scenes.map((s) => s.id)).toEqual([sceneA.id]); // A's own scene only — no sibling, no legacy
      expect(scenes[0]?.references).toEqual([{ kind: "character", id: "char-bea", name: "Bea" }]);

      const resB = await sceneList(getReq(chatB.id), ctx(chatB.id));
      const { scenes: scenesB } = await expectJson<{ scenes: { id: string; references: unknown[] }[] }>(resB, 200);
      expect(scenesB.map((s) => s.id)).toEqual([sceneB.id]);
      expect(scenesB[0]?.references).toEqual([]); // a scene with no recorded cast carries none

      await chatDelete(delReq(chatA.id), ctx(chatA.id));
      await chatDelete(delReq(chatB.id), ctx(chatB.id));
    });
  });

  describe.runIf(ready)("PATCH + DELETE /api/chats/:chatId/messages/:messageId", () => {
    it("overwrites one message's text in place (rewrite a refusal)", async () => {
      const messageId = await insertMessage(ids.chat, "assistant", "I cannot continue this roleplay.");
      const res = await msgPatch(patchMsgReq(ids.chat, messageId, { content: '[Mara] "Mmm — come closer."' }), msgCtx(ids.chat, messageId));
      expect(res.status).toBe(200);

      const after = await rows(ids.chat);
      expect(after.some((m) => m.content.includes("come closer"))).toBe(true);
      expect(after.some((m) => m.content.includes("cannot continue"))).toBe(false);
    });

    it("deletes a single message, leaving the rest (snip a refusal out of the window)", async () => {
      await insertMessage(ids.chat, "user", "keep me");
      const drop = await insertMessage(ids.chat, "assistant", "remove me");
      const res = await msgDelete(delMsgReq(ids.chat, drop), msgCtx(ids.chat, drop));
      expect(res.status).toBe(200);

      const after = await rows(ids.chat);
      expect(after.some((m) => m.content === "remove me")).toBe(false);
      expect(after.some((m) => m.content === "keep me")).toBe(true);
    });

    it("404s editing a message in a chat the user does not own, leaving it untouched", async () => {
      const foreign = await insertMessage(ids.otherChat, "assistant", "not yours");
      const res = await msgPatch(patchMsgReq(ids.otherChat, foreign, { content: "hijacked" }), msgCtx(ids.otherChat, foreign));
      expect(res.status).toBe(404);

      const [check] = await db()
        .select({ content: characterChatMessages.content })
        .from(characterChatMessages)
        .where(eq(characterChatMessages.id, foreign));
      expect(check?.content).toBe("not yours");
    });
  });

  describe.runIf(ready)("assistant-reply persist guard (delete-mid-stream race)", () => {
    it("persists the reply when its prompting line still exists", async () => {
      const promptId = await insertMessage(ids.chat, "user", "race: keep me");
      await persistAssistantReply({
        id: newId(),
        chatId: ids.chat,
        speakerCharacterId: ids.character,
        promptMessageId: promptId,
        content: "[Mara] persisted reply",
      });
      const after = await rows(ids.chat);
      expect(after.some((m) => m.role === "assistant" && m.content === "[Mara] persisted reply")).toBe(true);
      // Reset for the next case so the guard test below starts clean.
      await db().delete(characterChatMessages).where(eq(characterChatMessages.chatId, ids.chat));
    });

    it("drops the reply when its prompting line was deleted mid-stream", async () => {
      const promptId = await insertMessage(ids.chat, "user", "race: gone");
      // Simulate a delete (whole-chat or single-message) landing before the stream settles.
      await db().delete(characterChatMessages).where(eq(characterChatMessages.id, promptId));
      await persistAssistantReply({
        id: newId(),
        chatId: ids.chat,
        speakerCharacterId: ids.character,
        promptMessageId: promptId,
        content: "[Mara] orphan reply",
      });
      const after = await rows(ids.chat);
      expect(after.some((m) => m.content === "[Mara] orphan reply")).toBe(false);
      expect(after).toEqual([]); // nothing resurrected the cleared conversation
    });
  });
}
