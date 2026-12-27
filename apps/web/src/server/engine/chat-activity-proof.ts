import { createHash } from "node:crypto";
import { and, desc, eq, inArray, ne, sql } from "drizzle-orm";
import type { ActivitySource } from "@/contracts/turns/chat-activity-evidence";
import type { ActivityProof, ChatActivityReceipt } from "@/contracts/turns/chat-intimate";
import { parseChatMessageMeta } from "@/contracts/turns/chat-message-meta";
import { characterChatMessages as messages, characterChats, db, users, type Db } from "../db";
import { activityOpen, expireActivity } from "./chat-intimate";

type Reader = Pick<Db, "select">;
type Exchange = ActivityProof["current"];
export interface ActivityKey {
  chatId: string;
  partner: string;
  npc: string;
  promptId?: string;
}

export const versionOf = (content: string) => createHash("sha256").update(content).digest("hex");
export const activitySource = (id: string, content: string): ActivitySource => ({ id, version: versionOf(content) });

function dependencies(p: ActivityProof) {
  const refs: ActivitySource[] = [];
  for (const e of [p.current, ...p.authority]) {
    refs.push(e.reply);
    if (e.prompt) refs.push(e.prompt);
  }
  if (p.feedback) {
    refs.push(p.feedback.source, p.feedback.event.reply);
    if (p.feedback.event.prompt) refs.push(p.feedback.event.prompt);
  }
  for (const ref of [p.askFirstRevision?.revision, p.interest, p.context.support, p.context.close, p.context.privacy]) if (ref) refs.push(ref);
  return refs;
}

const fields = {
  id: messages.id, role: messages.role, npc: messages.speakerCharacterId, content: messages.content,
  trace: sql<string | null>`${messages.meta} ->> 'traceId'`,
  take: sql<string | null>`${messages.takes} ->> 'activeId'`,
  mode: sql<string | null>`${messages.meta} ->> 'inputMode'`,
};

/** Compare the same bounded dependency set at preparation and again under
 * row locks at settlement. A change to an unrelated line doesn't rewrite
 * learning. A gap, missing prompt or mismatched take never authorizes onset. */
export async function readActivityCut(key: ActivityKey, tx?: Reader) {
  const { chatId, partner, npc, promptId } = key;
  const client = tx ?? db();
  const owner = client.select({
    place: sql<string>`coalesce(${characterChats.sceneMemory} ->> 'current', '')`,
    partner: sql<string | null>`coalesce(nullif(${characterChats.playerState} ->> 'personaId', ''), ${users.defaultPersonaId})`,
  }).from(characterChats).innerJoin(users, eq(characterChats.ownerId, users.id))
    .where(eq(characterChats.id, chatId));
  const [chat] = await (tx ? owner.for("update", { of: characterChats }) : owner);
  const previous = and(eq(messages.chatId, chatId), promptId ? ne(messages.id, promptId) : undefined);
  const order = [desc(messages.createdAt), desc(messages.id)];
  const predecessor = client.select({ id: messages.id, meta: messages.meta }).from(messages).where(and(
    previous, eq(messages.role, "assistant"), sql`${messages.meta} ? 'intimate'`,
    sql`coalesce(${messages.meta} #>> '{intimate,sniff,scope,actor}', ${partner}) = ${partner}`,
  )).orderBy(...order).limit(1);
  const [row] = await (tx ? predecessor.for("update") : predecessor);
  const [tail] = await client.select({ id: messages.id }).from(messages).where(previous).orderBy(...order).limit(1);
  const receipt = row && parseChatMessageMeta(row.meta).intimate;
  const p = receipt?.proof;
  const ids = new Set(p ? dependencies(p).map(ref => ref.id) : []);
  if (row) ids.add(row.id);
  if (promptId) ids.add(promptId);
  const query = client.select(fields).from(messages)
    .where(and(eq(messages.chatId, chatId), inArray(messages.id, [...ids]))).orderBy(messages.id);
  const rows = await (tx ? query.for("update") : query);
  const indexed = new Map(rows.map(r => [r.id, r]));
  const player = (ref: ActivitySource) => {
    const source = indexed.get(ref.id);
    return source?.role === "user" && source.mode !== "narrator" && versionOf(source.content) === ref.version;
  };
  const matches = ({ prompt, reply }: Exchange) => {
    const source = indexed.get(reply.id);
    return (!prompt || player(prompt)) && source?.role === "assistant" && source.npc === npc &&
      source.trace === reply.trace && source.take === reply.take && versionOf(source.content) === reply.version;
  };
  const stamp = versionOf(JSON.stringify([chat, row?.id, row?.meta, tail?.id, rows]));
  const prompt = promptId ? indexed.get(promptId) : undefined;
  const base = {
    stamp, key, wasOpen: !!receipt && activityOpen(receipt), rowId: row?.id, reply: row && indexed.get(row.id)?.content,
    invalid: chat?.partner !== partner || (!!promptId && (prompt?.role !== "user" || prompt.mode === "narrator")),
    prompt: prompt?.content, place: chat?.place ?? "",
  };
  const absent = { ...base, receipt: undefined, gap: true };
  if (!row || !receipt || receipt.sniff.scope.recipient !== npc || receipt.sniff.scope.actor !== partner) {
    return row ? { ...absent, invalid: true } : absent;
  }
  if (!p) {
    // Preserve negative decisions, never import unversioned positive evidence.
    delete receipt.disclosure;
    receipt.sniff.recipient.knowsInterest = false;
    return { ...base, receipt: expireActivity(receipt), gap: true };
  }
  const current = p.current;
  let gap = !!p.closed || row.id !== tail?.id || current.reply.id !== row.id ||
    receipt.guard !== (current.prompt?.id ?? current.reply.id) || !matches(current) ||
    (activityOpen(receipt) && (!p.authority.length || !p.authority.every(matches)));
  if (!p.interest || !player(p.interest) || receipt.disclosure !== p.interest.id) {
    if (receipt.sniff.recipient.knowsInterest && receipt.sniff.proposer === npc) gap = true;
    delete receipt.disclosure;
    delete p.interest;
    receipt.sniff.recipient.knowsInterest = false;
  }
  // Editing away an instruction cannot relax a boundary. Only an explicit
  // correction by the speaker can release the restriction on new offers.
  if (p.askFirstRevision && !player(p.askFirstRevision.revision)) {
    p.askFirst = p.askFirstRevision.original;
    delete p.askFirstRevision;
    if (receipt.sniff.proposer === npc) gap = true;
  }
  if (p.feedback && (!player(p.feedback.source) || !matches(p.feedback.event))) {
    delete p.feedback;
    delete receipt.sniff.actor.experience;
  }
  for (const fact of ["support", "close", "privacy"] as const) {
    const ref = p.context[fact];
    if (ref && !player(ref)) {
      delete p.context[fact];
      if (activityOpen(receipt) && !receipt[receipt.focus].condition) gap = true;
    }
  }
  if (gap) p.context = p.context.separated ? { separated: true } : {};
  const verified = gap ? expireActivity(receipt) : receipt;
  if (p.withdrawn) {
    const playerRole = verified.focus === "sniff" ? "actor" : "recipient";
    verified[verified.focus][playerRole].refused = true;
  }
  return { ...base, receipt: verified, gap };
}

export type ActivityCut = Awaited<ReturnType<typeof readActivityCut>>;

/** A stop is effective before any provider call. Rerunning or deleting a
 * failed prompt cannot uncover the grant that preceded it. */
export async function closeActivityCut(cut: ActivityCut, withdrawn: boolean) {
  if (!cut.rowId || !cut.receipt?.proof) return cut;
  const id = cut.rowId;
  return db().transaction(async tx => {
    const live = await readActivityCut(cut.key, tx);
    // A take switch can veto a grant, never the same player's withdrawal
    // from that exchange. Rebase only this negative marker under the lock.
    const sameStop = withdrawn && !live.invalid && live.prompt === cut.prompt &&
      live.rowId === id && live.receipt?.proof && live.wasOpen;
    if (live.stamp !== cut.stamp && !sameStop) return { ...live, invalid: true };
    const marker = JSON.stringify(withdrawn ? { closed: true, withdrawn: true } : { closed: true });
    await tx.update(messages).set({
      meta: sql`jsonb_set(${messages.meta}, '{intimate,proof}',
        (${messages.meta} #> '{intimate,proof}') || ${marker}::jsonb)`,
    }).where(and(eq(messages.chatId, cut.key.chatId), eq(messages.id, id)));
    return readActivityCut(cut.key, tx);
  });
}

export function linkActivityProof(receipt: ChatActivityReceipt, proof: ActivityProof, retake: boolean) {
  if (activityOpen(receipt)) {
    if (retake) proof.authority.pop();
    if (proof.authority.length >= 32) return { ...expireActivity(receipt), proof: { ...proof, authority: [] } };
    proof.authority.push(proof.current);
  } else proof.authority = [];
  return { ...receipt, proof };
}
