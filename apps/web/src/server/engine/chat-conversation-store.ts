import { and, eq, sql } from "drizzle-orm";
import {
  conversationLineageSchema,
  type ConversationReceipt,
  type ConversationState,
} from "@/contracts/turns/chat-conversation";
import { diag, type DiagnosticSink } from "@/contracts";
import { characterChatMessages, characterChats, db } from "../db";

// Single-table Drizzle SELECTs can strip table qualifiers from Column
// interpolations. Here "id" must name the outer chat, never the inner reply.
const outerChatId = sql`${characterChats}.${sql.identifier(characterChats.id.name)}`;

/** An actually present assistant take and its prompting line (if it had one). */
const hasReceiptRows = (receipt: ReturnType<typeof sql>) => sql<boolean>`exists (
  select 1 from ${characterChatMessages} as reply
  where reply.chat_id = ${outerChatId}
    and reply.role = 'assistant'
    and reply.id = (${receipt} ->> 'replyId')
    and reply.meta ->> 'traceId' = (${receipt} ->> 'traceId')
    and exists (
      select 1 from ${characterChatMessages} as guard
      where guard.chat_id = reply.chat_id
        and guard.id = (${receipt} ->> 'guardId')
        and (guard.role = 'user' or guard.id = reply.id)
    )
)`;

interface ConversationCut {
  /** Compare-and-set against exactly the row that supplied this cut. */
  raw: unknown;
  previous: ConversationReceipt | null;
}

export async function readConversationCut(input: {
  chatId: string;
  npcId: string;
  replaceReplyId?: string;
  sink?: DiagnosticSink;
}): Promise<ConversationCut | null> {
  try {
    const [row] = await db()
      .select({
        raw: characterChats.conversationState,
        currentExists: hasReceiptRows(sql`${characterChats.conversationState} -> 'current'`),
        beforeExists: hasReceiptRows(sql`${characterChats.conversationState} -> 'before'`),
      })
      .from(characterChats)
      .where(eq(characterChats.id, input.chatId))
      .limit(1);
    if (!row) return null;
    const parsed = conversationLineageSchema.safeParse(row.raw);
    if (!parsed.success) {
      if (row.raw && typeof row.raw === "object" && Object.keys(row.raw).length > 0) {
        input.sink?.push(diag("warn", "chat_conversation.state_invalid", "conversation state unreadable; starting without it"));
      }
      return { raw: row.raw, previous: null };
    }
    const { current, before } = parsed.data;
    const previous = row.currentExists && current.replyId !== input.replaceReplyId
      ? current
      : row.beforeExists ? before : null;
    return { raw: row.raw, previous: previous?.npcId === input.npcId ? previous : null };
  } catch {
    input.sink?.push(diag("warn", "chat_conversation.read_failed", "conversation state unavailable; no durable update on this turn"));
    return null;
  }
}

/**
 * No write unless the exact new reply is durable and its prompt still exists.
 * An OOC/stopped/failed attempt never calls here. A repeated or stale settle
 * cannot consume the deadline twice (one CAS against the captured projection).
 * The undo state is deliberately bounded to the one in-place rerun Vesper admits.
 */
export async function commitConversation(input: {
  chatId: string;
  npcId: string;
  replyId: string;
  guardId: string;
  traceId: string;
  state: ConversationState;
  cut: ConversationCut;
  sink: DiagnosticSink;
}): Promise<boolean> {
  const { chatId, npcId, replyId, guardId, traceId, state, cut, sink } = input;
  const current: ConversationReceipt = { npcId, replyId, guardId, traceId, state };
  const fresh = { current, before: cut.previous };
  try {
    const [written] = await db()
      .update(characterChats)
      .set({ conversationState: fresh })
      .where(and(
        eq(characterChats.id, chatId),
        sql`${characterChats.conversationState} = ${JSON.stringify(cut.raw)}::jsonb`,
        hasReceiptRows(sql`${JSON.stringify(current)}::jsonb`),
      ))
      .returning({ id: characterChats.id });
    return written !== undefined;
  } catch {
    sink.push(diag("warn", "chat_conversation.write_failed", "conversation advance did not commit; the reply is unchanged"));
    return false;
  }
}
