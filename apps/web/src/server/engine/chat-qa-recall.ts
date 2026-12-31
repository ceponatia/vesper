/**
 * Operator-only recall ablation for one synthetic QA conversation.
 * Both values must be configured by the server operator for synthetic QA. Ownership comes
 * from the stored chat, not a request body or browser flag.
 */
export function chatQaRecallSuppressed(ownerId: string, chatId: string): boolean {
  const qaOwnerId = process.env.CHAT_QA_RECALL_OFF_OWNER_ID;
  const qaChatId = process.env.CHAT_QA_RECALL_OFF_CHAT_ID;
  return Boolean(qaOwnerId && qaChatId && qaOwnerId === ownerId && qaChatId === chatId);
}
