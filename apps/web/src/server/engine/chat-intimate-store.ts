import { naturalActivitiesEnabled } from "./chat-activity-release";
import { readActivityCut, versionOf } from "./chat-activity-proof";
import { prepareGuardedActivity, type ActivityHost, type PreparedActivity } from "./chat-activity-store";
import { and, desc, eq, inArray, ne, sql } from "drizzle-orm";
import { diag, type DiagnosticSink } from "@/contracts/diagnostics";
import { activityLine, type ChatActivityReceipt } from "@/contracts/turns/chat-intimate";
import { isActivityAdult } from "@/contracts/world/life-stage";
import { resolveChatPersona } from "../players";
import { isOutOfCharacterOnly } from "@/contracts/turns/chat-conversation";
import { parseChatMessageMeta, type ChatMessageMeta } from "@/contracts/turns/chat-message-meta";
import { characterChatMessages as messages, db } from "../db";
import { activityBoundary, activityDirection, activityOpen, activityView, expireActivity, prepareActivity, type ActivityTurn } from "./chat-intimate";

type Input = Omit<ActivityTurn, "line" | "previous" | "withdrawal"> & {
  chatId: string;
  host?: ActivityHost;
  content: string;
  storyteller: boolean;
  retake?: ChatMessageMeta;
  sink: DiagnosticSink;
};

const unavailable = "Keep the exchange non-intimate. No agreement, physical action or sensory observation is established.";

// Positive commands require a whole line. Accept a standalone refusal or
// explicit withdrawal in a longer sentence, without treating "no plans" as one.
const withdraws = (content: string) => activityLine(content) === "stop"
  || /(?:^|[.!?,“”"]\s*)no\b|\bno(?=\s*(?:$|[,.!?…"”]))/iu.test(content.trim())
  || /\b(?:stop|withdraw|enough|no (?:more|thanks?|thank you)|don['’]t|do not|pull away|let go|not now|changed my mind|back off|leave me alone|want out)\b/iu.test(content);

// A later quiet exchange must not replace the actual evidence of assent.
// Recheck only the bounded set of lines that established this open activity.
async function sourcesMatch(chatId: string, r: ChatActivityReceipt) {
  if (r.proof) {
    delete r.disclosure;
    r.sniff.recipient.knowsInterest = false;
    return false;
  }
  const entries = Object.entries(r.sources);
  const ids = [r.guard, ...entries.map(([, id]) => id)];
  if (r.disclosure) ids.push(r.disclosure);
  const rows = await db().select({ id: messages.id, content: messages.content, role: messages.role })
    .from(messages).where(and(eq(messages.chatId, chatId), inArray(messages.id, ids)));
  if (r.disclosure && !rows.some(row => row.id === r.disclosure && row.role === "user" && activityLine(row.content) === "disclose")) {
    // The parsed receipt is a fresh local copy, never the persisted object.
    delete r.disclosure;
    r.sniff.recipient.knowsInterest = false;
    return false;
  }
  const guard = rows.find(row => row.id === r.guard);
  if (!guard || (guard.role === "user" && (activityLine(guard.content) !== r.line ||
      (activityOpen(r) && withdraws(guard.content))))) return false;
  return entries.every(([key, id]) => rows.some(row => row.id === id && row.role === "user" && activityLine(row.content) === key));
}

/** Read only this chat's committed pair. A missing predecessor never revives a pending grant. */
async function readPrevious(input: Pick<Input, "chatId" | "partner" | "npc"> & Partial<Pick<Input, "guard" | "sink">>) {
  const { chatId, guard, partner, npc } = input;
  const previous = and(eq(messages.chatId, chatId), guard ? ne(messages.id, guard) : undefined);
  const [row] = await db().select({
    id: messages.id, meta: messages.meta,
  }).from(messages).where(and(
    previous, eq(messages.role, "assistant"),
    sql`${messages.meta} ? 'intimate'`,
    sql`coalesce(${messages.meta} #>> '{intimate,sniff,scope,actor}', ${partner}) = ${partner}`,
  )).orderBy(desc(messages.createdAt), desc(messages.id)).limit(1);
  if (!row) return undefined;
  const receipt = parseChatMessageMeta(row.meta, input.sink).intimate;
  if (!receipt || receipt.sniff.scope.recipient !== npc || receipt.sniff.scope.actor !== partner) return null;
  const [latest] = await db().select({ id: messages.id }).from(messages).where(previous)
    .orderBy(desc(messages.createdAt), desc(messages.id)).limit(1);
  const verified = await sourcesMatch(chatId, receipt);
  return { receipt, gap: !verified || latest?.id !== row.id };
}

export async function prepareChatActivity(input: Input): Promise<PreparedActivity> {
  if (input.host && !input.storyteller && naturalActivitiesEnabled()) return prepareGuardedActivity(input, input.host);
  const { storyteller, content, present, guard, retake } = input;
  const line = storyteller ? undefined : activityLine(content);
  const withdrawal = !storyteller && withdraws(content);
  const leftPosition = /\b(?:stand(?:s|ing)? up|(?:sit|lean|move|step|draw|pull) back|out of reach|walk away|leave the (?:room|sofa)|get up|move away)\b/iu.test(content);
  const reset = input.reset || (leftPosition && line !== "finish");
  const turn = { ...input, line, withdrawal, reset };
  // A retake re-renders the committed moment. No second transition or new
  // invitation from a changed character sheet. Never bypass a new safety veto.
  if (retake) {
    const saved = retake.intimate ? structuredClone(retake.intimate) : undefined;
    if (!saved) return line || retake.extra.intimate ? { direction: unavailable } : {};
    if (saved.guard !== guard || saved.sniff.scope.actor !== input.partner || saved.sniff.scope.recipient !== input.npc ||
        !present || reset || saved.line !== line || (activityOpen(saved) && withdrawal) ||
        !(await sourcesMatch(input.chatId, saved)) || (activityOpen(saved) && (activityBoundary(turn, saved.focus) || !input.profile ||
          input.facts.occupied || input.facts.tired || input.facts.mood === "distressed" || (saved.sniff.phase === "underway" && !input.facts.feetBare)))) {
      return { direction: unavailable, receipt: expireActivity(saved) };
    }
    if (saved.scent && saved.scent !== input.facts.scent) delete saved.scent;
    return { direction: activityDirection(saved) };
  }
  if (storyteller || isOutOfCharacterOnly(content)) return {};
  const prior = await readPrevious(input);
  if (prior === null) return { direction: unavailable };
  if (!prior && !line) return {};
  const receipt = prepareActivity({
    ...turn,
    previous: prior?.receipt,
    reset: reset || prior?.gap === true,
  });
  if ((!present || input.facts.occupied) && !prior) return { direction: unavailable };
  if (!present && prior) {
    input.sink.push(diag("info", "chat_activity.unavailable", "Activity context is unavailable on this turn"));
  }
  return {
    receipt,
    direction: present && !input.facts.occupied ? activityDirection(receipt)
      : line || activityOpen(prior?.receipt ?? receipt) ? unavailable : undefined,
  };
}

/** Do not delete a committed ending and thereby uncover the earlier agreement. */
export async function isActivityReply(chatId: string, id: string) {
  const [row] = await db().select({ id: messages.id }).from(messages)
    .where(and(eq(messages.chatId, chatId), eq(messages.id, id), eq(messages.role, "assistant"),
      sql`(${messages.meta} ? 'contextual' or (
        ${messages.meta} ? 'intimate' and case when ${messages.meta} #>> '{intimate,proof,v}' = '1'
        then ${messages.meta} #>> '{intimate,result}' <> 'idle' and
          (${messages.meta} #>> '{intimate,result}' <> 'wait' or ${messages.meta} #>> '{intimate,line}' is not null)
        else ${messages.meta} #>> '{intimate,result}' <> 'idle' or ${messages.meta} #>> '{intimate,line}' is not null
      end))`))
    .limit(1);
  return !!row;
}

/** Opt in via the player's own profile or earlier play, never the NPC's private interests. */
export async function readChatActivityView(chatId: string, ownerId: string, npc: string) {
  const player = await resolveChatPersona({ chatId, ownerId });
  if (!player.id || !isActivityAdult(player.profile)) return undefined;
  if (naturalActivitiesEnabled()) {
    const cut = await readActivityCut({ chatId, npc, partner: player.id });
    const r = cut.receipt;
    if (cut.invalid || (!player.profile?.intimatePreference && !r?.disclosure && (!r?.line || r.line === "pause") && !r?.sniff.revision && !r?.footjob.revision)) return undefined;
    return activityView(r?.proof && r.proof.place !== versionOf(cut.place) ? expireActivity(r) : r);
  }
  const prior = await readPrevious({ chatId, npc, partner: player.id });
  if (prior === null || (!prior && !player.profile?.intimatePreference)) return undefined;
  return activityView(prior?.gap ? expireActivity(prior.receipt) : prior?.receipt);
}
