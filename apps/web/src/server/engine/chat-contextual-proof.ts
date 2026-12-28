import { isDeepStrictEqual } from "node:util";
import { and, desc, eq, sql } from "drizzle-orm";
import { closeContextualTurn } from "@vesper/simulation-core/activities";
import { CONTEXTUAL_EXCHANGE_LIMIT, type ContextualReceipt } from "@/contracts/turns/chat-contextual-receipt";
import { parseChatMessageMeta } from "@/contracts/turns/chat-message-meta";
import type { DiagnosticSink } from "@/contracts/diagnostics";
import {
  characterChatMessages as messages, characterChats, characterChatState as actor, chatParticipants, characters, personas, db, users, type Db,
} from "../db";
import { activitySource, versionOf } from "./chat-activity-proof";
import { contextualRequiresSpeech, contextualSpeech, contextualVisible } from "./chat-contextual-visible";

export interface ContextualKey {
  chatId: string;
  player: string;
  npc: string;
  promptId: string;
  replyId: string;
  retake: boolean;
  sceneStamp: string;
  sink: DiagnosticSink;
}

/** Capture before loading the turn inputs and compare under lock after
 * narration. The reader never receives any of these private columns. */
export async function contextualSceneStamp(chatId: string, npc: string, tx?: Pick<Db, "select">) {
  const client = tx ?? db();
  const scenario = client.select({
    player: characterChats.playerState, plans: characterChats.plans, clock: characterChats.clockMinutes,
    scene: characterChats.scene, cast: characterChats.supportingCast, place: characterChats.sceneMemory,
    conversation: characterChats.conversationState,
  }).from(characterChats).where(eq(characterChats.id, chatId));
  const state = client.select({
    presence: actor.presence, meters: actor.meters, conditions: actor.conditions, traits: actor.traitOverlays,
    regard: actor.regard, familiarity: actor.familiarity,
  }).from(actor).where(and(eq(actor.chatId, chatId), eq(actor.characterId, npc)));
  const [chat] = await (tx ? scenario.for("update") : scenario);
  const [member] = await (tx ? state.for("update") : state);
  return versionOf(JSON.stringify([chat, member]));
}

/** Verify the same finite transcript under row locks at settlement. A fresh
 * send ends at its prompt. Only a retake can end at an existing reply. */
export async function readContextualCut(key: ContextualKey, tx?: Pick<Db, "select">) {
  const client = tx ?? db();
  const { chatId, player, npc, promptId, replyId, retake } = key;
  const owner = client.select({
    player: sql<string>`coalesce(nullif(${characterChats.playerState} ->> 'personaId', ''), ${users.defaultPersonaId})`,
    npc: chatParticipants.characterId, characterVersion: characters.updatedAt, playerVersion: personas.updatedAt,
  }).from(characterChats)
    .innerJoin(users, eq(users.id, characterChats.ownerId))
    .innerJoin(personas, and(eq(personas.ownerId, users.id), eq(personas.id, player)))
    .innerJoin(chatParticipants, eq(chatParticipants.chatId, characterChats.id))
    .innerJoin(characters, eq(characters.id, chatParticipants.characterId))
    .where(eq(characterChats.id, chatId)).limit(2);
  const seats = await (tx ? owner.for("update") : owner);
  const chat = seats[0];
  if (!chat || seats.length !== 1 || chat.player !== player || chat.npc !== npc) return;
  const query = client.select({
    id: messages.id, role: messages.role, speaker: messages.speakerCharacterId, content: messages.content,
    trace: sql<string | null>`${messages.meta} ->> 'traceId'`,
    take: sql<string | null>`${messages.takes} ->> 'activeId'`,
    mode: sql<string | null>`${messages.meta} ->> 'inputMode'`,
    receipt: sql<unknown>`${messages.meta} -> 'contextual'`,
  }).from(messages).where(eq(messages.chatId, chatId))
    .orderBy(desc(messages.createdAt), desc(messages.id)).limit(2 * CONTEXTUAL_EXCHANGE_LIMIT + 1);
  const rows = await (tx ? query.for("update") : query);
  const prompt = rows[retake ? 1 : 0];
  const isPlayer = (row: typeof rows[number]) => row.role === "user" && (!row.mode || row.mode === "player");
  if (!prompt || prompt.id !== promptId || !isPlayer(prompt)) return;
  const sceneStamp = await contextualSceneStamp(chatId, npc, tx);
  const stamp = versionOf(JSON.stringify([chat, sceneStamp, rows]));
  const tail = rows[retake ? 0 : 1];
  const cut = { stamp, key, source: activitySource(prompt.id, prompt.content), rowId: tail?.id,
    stale: sceneStamp !== key.sceneStamp, prior: undefined, history: [], question: false };
  if (!tail?.receipt) return retake ? undefined : cut;
  const receipt = parseChatMessageMeta({ contextual: tail.receipt }, key.sink).contextual;
  if (!receipt || (retake && tail.id !== replyId)) return;
  const { state, speech, history } = receipt;
  const current = history.at(-1);
  if (state.player !== player || state.npc !== npc || current?.reply.id !== tail.id ||
      !isDeepStrictEqual(state.source, current.prompt)) return;
  const stale = { ...cut, stale: true, prior: receipt };
  if (contextualRequiresSpeech(state) !== !!speech ||
      (speech && (!isDeepStrictEqual(contextualSpeech(state, speech.voice), speech) ||
        !contextualVisible(speech, tail.content)))) return stale;

  // Do not accept a well-shaped pointer to an unrelated turn, or a
  // commitment whose milestones are out of order.
  const c = state.commitment;
  const sources = new Map(history.map(({ prompt }, i) => [prompt.id, { ...prompt, i }]));
  const position = (source: typeof state.source) => {
    const ref = sources.get(source.id);
    return ref?.version === source.version ? ref.i : -1;
  };
  if ([...state.knowledge, ...state.physical].some(fact => position(fact.source) < 0)) return;
  if (c) {
    let last = -1;
    for (const ref of [c.proposed, c.accepted, c.satisfied, c.started, c.completed]) {
      if (!ref) continue;
      const index = position(ref);
      if (index <= last) return;
      last = index;
    }
  }
  const lines = [];
  let offset = retake ? 0 : 1;
  for (const ref of history.slice().reverse()) {
    const answer = rows[offset++];
    const question = rows[offset++];
    if (!question || !answer || !isPlayer(question) || answer.role !== "assistant" || answer.speaker !== npc ||
        ref.reply.id !== answer.id || ref.reply.take !== answer.take || ref.reply.trace !== answer.trace ||
        ref.reply.version !== versionOf(answer.content) || ref.prompt.id !== question.id ||
        ref.prompt.version !== versionOf(question.content)) return stale;
    lines.push({ source: activitySource(answer.id, answer.content), speaker: npc, content: answer.content },
      { source: ref.prompt, speaker: player, content: question.content });
  }
  return { ...cut, prior: receipt, history: lines.reverse(), question: tail.content.includes("?") };
}

export type ContextualCut = NonNullable<Awaited<ReturnType<typeof readContextualCut>>>;

/** Only negative outcomes may survive a failed narrator. The earlier
 * grant cannot resurface through deletion of a failed prompt. */
export async function closeContextualCut(cut: ContextualCut, withdrawn: boolean) {
  if (!cut.prior || !cut.rowId) return;
  const id = cut.rowId;
  const state = closeContextualTurn(cut.prior.state, withdrawn);
  if (state === cut.prior.state) return cut;
  const closed: ContextualReceipt = { ...cut.prior, speech: undefined, state };
  return db().transaction(async tx => {
    const fresh = await readContextualCut(cut.key, tx);
    // A display-only switch cannot veto this player's withdrawal.
    const sameStop = withdrawn && fresh?.rowId === id && fresh.source.version === cut.source.version &&
      fresh.prior?.state.commitment?.id === cut.prior?.state.commitment?.id &&
      isDeepStrictEqual(fresh.prior?.state, cut.prior?.state);
    if (!fresh || (fresh.stamp !== cut.stamp && !sameStop)) return;
    await tx.update(messages).set({
      meta: sql`jsonb_set(${messages.meta}, '{contextual}', ${JSON.stringify(closed)}::jsonb)`,
    }).where(and(eq(messages.chatId, cut.key.chatId), eq(messages.id, id)));
    const next = await readContextualCut(cut.key, tx);
    return fresh.stamp === cut.stamp ? next : undefined;
  });
}
