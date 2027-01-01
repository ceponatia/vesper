import { and, desc, eq, isNull, sql } from "drizzle-orm";
import { z } from "zod";
import {
  diag,
  type ContactEventRef,
  type ContactLifecycleCommit,
  type DiagnosticSink,
  type SceneState,
} from "@/contracts";
import { parseOrNull } from "@/lib/parse";
import { characterChatMessages, characterChats, chatNpcSceneDecisions, db } from "../../db";
import {
  chatContactEventRowsFor,
  insertVerifiedChatContactRows,
  type ChatContactLedgerKey,
} from "../chat-contact-events";
import {
  type ChatNpcSceneDecisionEnvelope,
  chatNpcReplyHash,
  npcSceneDecisionEquivalent,
  CHAT_NPC_SCENE_DECISIONS_PATH,
  type NpcSceneDecisionMode,
  type NpcSceneDecisionStatus,
  type NpcSceneDecisionPayload,
  npcSceneDecisionModes,
  npcSceneDecisionStatuses,
  parseNpcSceneDecisionPayload,
} from "./payload";

/**
 * THE NPC REPLY-SCENE DECISION ENVELOPE — durable identity for every outcome of
 * the reply-scene leg, empty ones included.
 *
 * `chat_contact_events` records what a decision COMMITTED; nothing recorded what
 * a decision WAS. A movement lands only in `character_chats.scene`, and a
 * trigger miss, a timeout, or an all-rejected proposal set lands nowhere at all
 * — so a retry could silently reclassify the same persisted reply into
 * different authority, and the dev inspector could explain a contact row but
 * never a movement or a silence. One row per assistant message fixes both: the
 * envelope is the tombstone the reuse check reads, and it is the TRACE the
 * inspector reads (there is deliberately no best-effort `lastSceneDecisionTrace`
 * field on the chat).
 *
 * ## The guarded transaction (`recordChatNpcSceneDecision`)
 *
 * One transaction owns the envelope, the reply's contact rows, and the scene
 * projection, under four explicit predicates — each one a WHY, not a
 * formality:
 *
 * 1. **The assistant row still exists in this chat and its stored content
 *    hashes to `reply_hash`.** The decision was made about exact reply bytes; a
 *    reply that was deleted or re-taken mid-decision is a decision about
 *    nothing, and committing it would attach authority to prose nobody kept.
 * 2. **`character_chats.scene` is JSONB-equal to the expected post-settle base
 *    scene** (compare-and-swap). The resolvers validated candidates against
 *    THAT projection; if anything else wrote the column since, the validation
 *    proves nothing about the column's current value, so zero matched rows is a
 *    typed `stale_scene` and a full rollback.
 * 3. **No envelope exists for this assistant message, or the existing one is
 *    canonical-byte-equivalent to the attempted one.** The unique
 *    (chat, assistant message) key is the first-writer race's arbiter: an
 *    equivalent loser is an idempotent retry (`reused`, nothing written); a
 *    non-equivalent loser would be a SECOND opinion about the same reply and
 *    fails closed (`envelope_conflict`).
 * 4. **Every conflicting contact row under the reply event ref matches
 *    exactly** — the same verified idempotency the player ledger runs, through
 *    the same shared helper (`insertVerifiedChatContactRows`), because "the key
 *    is taken" and "the key is taken by this very write" are different facts.
 *
 * The ONLY committing path is `recorded`. Every other outcome throws an
 * internal abort and rolls the whole transaction back, so "nothing was written"
 * is structural rather than argued case by case — an empty rollback costs
 * nothing, and a partial write can never leak past a typed result. Callers get
 * diagnostics, never exceptions (docs/resilience.md §2).
 *
 * ## The retake prune
 *
 * `deleteChatNpcSceneDecision` is UNCONDITIONAL by design — no flag checks
 * inside, mirroring `deleteChatContactEventsForGuard`'s ruling: pruning the
 * durable record of a discarded take is hygiene of state that already exists,
 * and gating it would let an on→off→retake sequence strand an old take's
 * envelope under the very key the next take must write (which predicate 3 would
 * then refuse forever). Cascade deletion on the assistant-message FK remains
 * the hard-delete backstop.
 *
 * ## Degradation
 *
 * The stored payload is parsed with `parseOr` at every read boundary: a
 * malformed blob degrades to the empty payload with a diagnostic, never a
 * throw. The envelope's semantic columns are narrowed the same way a contact
 * row is — a row this module cannot narrow is dropped from the read, and the
 * caller sees `null` plus the diagnostic rather than a crash.
 */

/** The diagnostic code every persistence conflict files. */
export const NPC_SCENE_DECISION_PERSISTENCE_CONFLICT = "npc_scene_decision.persistence_conflict";

// ---------------------------------------------------------------------------
// The guarded transaction
// ---------------------------------------------------------------------------

export interface RecordChatNpcSceneDecisionInput {
  readonly chatId: string;
  readonly assistantMessageId: string;
  readonly envelope: ChatNpcSceneDecisionEnvelope;
  /**
   * The reply-side contact half. `commits` may be empty — a movement-only,
   * no-row, `trigger_miss`, or `degraded` decision still records its envelope
   * and still runs the scene CAS. Rows are stamped with the ENVELOPE's story
   * minute (truncated once for the whole decision, per the spec).
   */
  readonly contact: {
    /** The retake guard the rows hang on (the assistant row, for reply-side events). */
    readonly guardMessageId: string;
    /** The reply event ref — `contact-reply:<assistantMessageId>` (`chatReplyContactEventRef`). */
    readonly eventRef: ContactEventRef;
    readonly commits: readonly ContactLifecycleCommit[];
  };
  /**
   * The scene CAS. `expectedBase` is the post-settle projection EXACTLY as the
   * reply-scene leg reloaded it (`null` ⇒ the column is expected to still be
   * SQL NULL — a pre-feature row). `next` may equal `expectedBase`: the CAS
   * still runs, because "the scene did not change" is only true if nothing
   * else changed it either.
   */
  readonly scene: {
    readonly expectedBase: SceneState | null;
    readonly next: SceneState;
  };
  /** Conflict outcomes file `npc_scene_decision.persistence_conflict` here. */
  readonly sink?: DiagnosticSink;
}

/**
 * What the transaction did. `recorded` is the ONLY outcome that wrote anything;
 * every other case rolled the whole transaction back (or never wrote), so a
 * caller can treat "not recorded and not reused" as "the database does not
 * carry my decision" without per-case reasoning.
 */
export type ChatNpcSceneDecisionRecordResult =
  | { readonly status: "recorded"; readonly insertedContactRows: number }
  /** An equivalent envelope already stands — the idempotent retry / lost-but-agreeing race. */
  | { readonly status: "reused" }
  /** Predicate 2 failed: something else wrote `character_chats.scene` since the base cut. */
  | { readonly status: "stale_scene" }
  /** Predicate 1 failed: the reply row is gone, not an assistant row, or carries different bytes. */
  | { readonly status: "assistant_missing"; readonly reason: "row_missing" | "content_changed" }
  /** Predicate 3 failed: a NON-equivalent envelope holds the key. */
  | { readonly status: "envelope_conflict" }
  /** Predicate 4 failed: the reply event ref's keys are held by different records. */
  | { readonly status: "ledger_conflict"; readonly mismatched: readonly ChatContactLedgerKey[] };

/**
 * The abort. Thrown INSIDE the transaction for every non-`recorded` outcome —
 * including the ones that had written nothing yet — so rollback is the uniform
 * exit and "nothing was written" is structural. Caught at the boundary below
 * and turned back into a value (docs/resilience.md §2).
 */
class ChatNpcSceneDecisionAbort extends Error {
  readonly result: Exclude<ChatNpcSceneDecisionRecordResult, { status: "recorded" }>;

  constructor(result: Exclude<ChatNpcSceneDecisionRecordResult, { status: "recorded" }>) {
    super(`npc scene decision not recorded: ${result.status}`);
    this.name = "ChatNpcSceneDecisionAbort";
    this.result = result;
  }
}

/**
 * Record one reply's decision envelope, its contact rows, and the scene
 * projection — atomically, under the four predicates the module doc lays out.
 *
 * Supports every outcome shape the spec names: envelope + rows + scene
 * together; envelope-only (empty `commits`, `next` equal to `expectedBase`);
 * movement-only (empty `commits`, changed scene). Never throws for a conflict
 * — the typed result IS the answer, and `sink` carries the diagnostic.
 */
export async function recordChatNpcSceneDecision(
  input: RecordChatNpcSceneDecisionInput,
): Promise<ChatNpcSceneDecisionRecordResult> {
  const rows = chatContactEventRowsFor({
    chatId: input.chatId,
    guardMessageId: input.contact.guardMessageId,
    eventRef: input.contact.eventRef,
    storyMinute: input.envelope.storyMinute,
    commits: input.contact.commits,
  });

  let result: ChatNpcSceneDecisionRecordResult;
  try {
    result = await db().transaction(async (tx): Promise<ChatNpcSceneDecisionRecordResult> => {
      // Predicate 1 — the reply this decision is about still exists, byte for byte.
      const [assistantRow] = await tx
        .select({ role: characterChatMessages.role, content: characterChatMessages.content })
        .from(characterChatMessages)
        .where(
          and(
            eq(characterChatMessages.id, input.assistantMessageId),
            eq(characterChatMessages.chatId, input.chatId),
          ),
        )
        .limit(1);
      if (assistantRow === undefined || assistantRow.role !== "assistant") {
        throw new ChatNpcSceneDecisionAbort({ status: "assistant_missing", reason: "row_missing" });
      }
      if (chatNpcReplyHash(assistantRow.content) !== input.envelope.replyHash) {
        throw new ChatNpcSceneDecisionAbort({ status: "assistant_missing", reason: "content_changed" });
      }

      // Predicate 3 — first writer wins the unique key; a loser is judged, not
      // trusted. The conflicted insert wrote nothing, so the re-read + compare
      // decides between the idempotent retry and a genuine second opinion.
      const landedEnvelope = await tx
        .insert(chatNpcSceneDecisions)
        .values({
          chatId: input.chatId,
          assistantMessageId: input.assistantMessageId,
          replyHash: input.envelope.replyHash,
          digestHash: input.envelope.digestHash,
          schemaVersion: input.envelope.schemaVersion,
          mode: input.envelope.mode,
          storyMinute: input.envelope.storyMinute,
          status: input.envelope.status,
          baseSceneHash: input.envelope.baseSceneHash,
          resultSceneHash: input.envelope.resultSceneHash,
          payload: input.envelope.payload,
        })
        .onConflictDoNothing({
          target: [chatNpcSceneDecisions.chatId, chatNpcSceneDecisions.assistantMessageId],
        })
        .returning({ id: chatNpcSceneDecisions.id });
      if (landedEnvelope.length === 0) {
        const [existing] = await tx
          .select({
            replyHash: chatNpcSceneDecisions.replyHash,
            digestHash: chatNpcSceneDecisions.digestHash,
            schemaVersion: chatNpcSceneDecisions.schemaVersion,
            mode: chatNpcSceneDecisions.mode,
            storyMinute: chatNpcSceneDecisions.storyMinute,
            status: chatNpcSceneDecisions.status,
            baseSceneHash: chatNpcSceneDecisions.baseSceneHash,
            resultSceneHash: chatNpcSceneDecisions.resultSceneHash,
            payload: chatNpcSceneDecisions.payload,
          })
          .from(chatNpcSceneDecisions)
          .where(
            and(
              eq(chatNpcSceneDecisions.chatId, input.chatId),
              eq(chatNpcSceneDecisions.assistantMessageId, input.assistantMessageId),
            ),
          )
          .limit(1);
        // A key that conflicted and then vanished is a concurrent prune — the
        // decision landscape moved under us either way. Fail closed.
        if (existing === undefined || !npcSceneDecisionEquivalent(existing, input.envelope)) {
          throw new ChatNpcSceneDecisionAbort({ status: "envelope_conflict" });
        }
        throw new ChatNpcSceneDecisionAbort({ status: "reused" });
      }

      // Predicate 4 — the reply event ref's rows, inserted idempotently and
      // VERIFIED, through the same helper the player ledger's transaction runs.
      const { inserted, mismatched } = await insertVerifiedChatContactRows(tx, {
        chatId: input.chatId,
        eventRef: input.contact.eventRef,
        rows,
      });
      if (mismatched.length > 0) {
        throw new ChatNpcSceneDecisionAbort({ status: "ledger_conflict", mismatched });
      }

      // Predicate 2 — the compare-and-swap. Runs UNCONDITIONALLY (movement-only,
      // no-row, and unchanged-scene decisions included): matching zero rows is
      // the only proof that nothing else wrote the projection since the
      // post-settle cut this decision was resolved against.
      const swapped = await tx
        .update(characterChats)
        .set({ scene: sql`${JSON.stringify(input.scene.next)}::jsonb` })
        .where(
          and(
            eq(characterChats.id, input.chatId),
            input.scene.expectedBase === null
              ? isNull(characterChats.scene)
              : sql`${characterChats.scene} = ${JSON.stringify(input.scene.expectedBase)}::jsonb`,
          ),
        )
        .returning({ id: characterChats.id });
      if (swapped.length === 0) {
        throw new ChatNpcSceneDecisionAbort({ status: "stale_scene" });
      }

      return { status: "recorded", insertedContactRows: inserted };
    });
  } catch (error) {
    if (!(error instanceof ChatNpcSceneDecisionAbort)) throw error;
    result = error.result;
  }

  // Diagnostics over exceptions: a conflict is a story the shadow gate needs to
  // hear, not a crash. `reused` is silent — it is the designed idempotent path.
  if (result.status !== "recorded" && result.status !== "reused") {
    input.sink?.push(
      diag("warn", NPC_SCENE_DECISION_PERSISTENCE_CONFLICT, `decision envelope not recorded: ${result.status}`, {
        path: CHAT_NPC_SCENE_DECISIONS_PATH,
        context: {
          chatId: input.chatId,
          assistantMessageId: input.assistantMessageId,
          status: result.status,
          ...(result.status === "assistant_missing" ? { reason: result.reason } : {}),
          ...(result.status === "ledger_conflict" ? { mismatched: result.mismatched.length } : {}),
        },
      }),
    );
  }
  return result;
}

// ---------------------------------------------------------------------------
// The retake prune
// ---------------------------------------------------------------------------

/**
 * Drop one assistant message's decision envelope — the retake half.
 *
 * Runs UNCONDITIONALLY (no flag checks in here, and none belong in any caller's
 * path to it): "another take" must prune the discarded take's envelope beside
 * the `pre_exchange_scenario` restoration and the contact-row prune EVEN IF the
 * feature flags are now off, because predicate 3 would otherwise refuse the
 * regenerated take's new envelope forever — the old tombstone would hold the
 * unique key under different reply bytes. Deleting zero rows is the ordinary
 * answer for a chat that never ran the leg, and it costs nothing.
 */
export async function deleteChatNpcSceneDecision(
  chatId: string,
  assistantMessageId: string,
): Promise<{ deleted: number }> {
  const deleted = await db()
    .delete(chatNpcSceneDecisions)
    .where(
      and(
        eq(chatNpcSceneDecisions.chatId, chatId),
        eq(chatNpcSceneDecisions.assistantMessageId, assistantMessageId),
      ),
    )
    .returning({ id: chatNpcSceneDecisions.id });
  return { deleted: deleted.length };
}

// ---------------------------------------------------------------------------
// Reads
// ---------------------------------------------------------------------------

/** One envelope as a reader sees it — payload already through its boundary. */
export interface ChatNpcSceneDecisionRow {
  readonly id: string;
  readonly assistantMessageId: string;
  readonly replyHash: string;
  readonly digestHash: string;
  readonly schemaVersion: number;
  readonly mode: NpcSceneDecisionMode;
  readonly storyMinute: number;
  readonly status: NpcSceneDecisionStatus;
  readonly baseSceneHash: string;
  readonly resultSceneHash: string;
  readonly payload: NpcSceneDecisionPayload;
  readonly createdAt: Date;
}

/**
 * The narrowed semantic columns. `payload` is absent here on purpose — it has
 * its own boundary (`parseNpcSceneDecisionPayload`, which degrades instead of
 * dropping), while `mode`/`status` are the text columns a hand-edit could put
 * outside the vocabulary, and a row whose STATUS cannot be read is a row the
 * reader must do without.
 */
const chatNpcSceneDecisionRowSchema = z.object({
  id: z.string(),
  assistantMessageId: z.string(),
  replyHash: z.string(),
  digestHash: z.string(),
  schemaVersion: z.number().int(),
  mode: z.enum(npcSceneDecisionModes),
  storyMinute: z.number().int(),
  status: z.enum(npcSceneDecisionStatuses),
  baseSceneHash: z.string(),
  resultSceneHash: z.string(),
  createdAt: z.date(),
});

const decisionRowColumns = {
  id: chatNpcSceneDecisions.id,
  assistantMessageId: chatNpcSceneDecisions.assistantMessageId,
  replyHash: chatNpcSceneDecisions.replyHash,
  digestHash: chatNpcSceneDecisions.digestHash,
  schemaVersion: chatNpcSceneDecisions.schemaVersion,
  mode: chatNpcSceneDecisions.mode,
  storyMinute: chatNpcSceneDecisions.storyMinute,
  status: chatNpcSceneDecisions.status,
  baseSceneHash: chatNpcSceneDecisions.baseSceneHash,
  resultSceneHash: chatNpcSceneDecisions.resultSceneHash,
  payload: chatNpcSceneDecisions.payload,
  createdAt: chatNpcSceneDecisions.createdAt,
} as const;

/** Raw row → reader row, through both boundaries. `null` when the row cannot be narrowed. */
function narrowDecisionRow(
  row: Record<keyof typeof decisionRowColumns, unknown>,
  sink?: DiagnosticSink,
): ChatNpcSceneDecisionRow | null {
  const narrowed = parseOrNull(chatNpcSceneDecisionRowSchema, row, sink, CHAT_NPC_SCENE_DECISIONS_PATH);
  if (narrowed === null) return null;
  return { ...narrowed, payload: parseNpcSceneDecisionPayload(row.payload, sink) };
}

/**
 * The newest non-pruned envelope for a chat — the dev trace reader's read
 * (spec: "the envelope is the trace"). "Non-pruned" is structural: a pruned
 * envelope is a deleted row, so whatever exists is current. `null` for a chat
 * that never recorded one, or whose newest row cannot be narrowed (the
 * diagnostic says which).
 */
export async function newestChatNpcSceneDecision(
  chatId: string,
  sink?: DiagnosticSink,
): Promise<ChatNpcSceneDecisionRow | null> {
  const [row] = await db()
    .select(decisionRowColumns)
    .from(chatNpcSceneDecisions)
    .where(eq(chatNpcSceneDecisions.chatId, chatId))
    .orderBy(desc(chatNpcSceneDecisions.createdAt))
    .limit(1);
  if (row === undefined) return null;
  return narrowDecisionRow(row, sink);
}

/**
 * One assistant message's envelope — the reuse check's read ("before
 * classification, an existing envelope with the same reply hash is reused
 * regardless of current flags"). The wiring stage calls this before spending a
 * classifier call; landing it here keeps the read beside the write it mirrors.
 */
export async function loadChatNpcSceneDecision(
  chatId: string,
  assistantMessageId: string,
  sink?: DiagnosticSink,
): Promise<ChatNpcSceneDecisionRow | null> {
  const [row] = await db()
    .select(decisionRowColumns)
    .from(chatNpcSceneDecisions)
    .where(
      and(
        eq(chatNpcSceneDecisions.chatId, chatId),
        eq(chatNpcSceneDecisions.assistantMessageId, assistantMessageId),
      ),
    )
    .limit(1);
  if (row === undefined) return null;
  return narrowDecisionRow(row, sink);
}
