import { z } from "zod";

import { narratorRunProvenanceSchema } from "@/contracts/narrator-prompts";
import { chatActivityViewSchema } from "@/contracts/turns/chat-intimate";
import { parseChatMessageMeta } from "@/contracts/turns/chat-message-meta";
import { chatCapabilityManifestSchema, chatReplyFailureSchema, milestoneSchema } from "@/contracts";

import { arrayOf, idSchema, listOf, nameSchema, optionalId, optionalText, textOr } from "./shared";

// The transcript stays here; lane-specific response contracts remain accessible
// through these existing exports without making this client a state authority.
export {
  garmentPartControlSchema,
  type GarmentPartControl,
  garmentPartConditionSchema,
  type GarmentPartCondition,
  garmentDepositReadoutSchema,
  type GarmentDepositReadout,
  garmentDamageReadoutSchema,
  type GarmentDamageReadout,
  garmentReadoutSchema,
  type GarmentReadout,
  chatStateSnapshotSchema,
  type ChatStateSnapshot,
  type ChatStateEdit,
} from "./chat-schemas/state";
export {
  chatRelationshipSchema,
  type ChatRelationship,
  liveEdgeRecordSchema,
  type LiveEdgeRecord,
  type AuthoredEdgeRecord,
  chatRelationshipsSchema,
  type ChatRelationships,
  libraryRelationshipsSchema,
  libraryRelationshipsConflictSchema,
  type LibraryRelationships,
} from "./chat-schemas/relationships";
export {
  chatWorldSchema,
  type ChatWorld,
  simTravelResultSchema,
  type SimTravelResult,
  simMoveTogetherResultSchema,
  type SimMoveTogetherResult,
  simGiveItemResultSchema,
  type SimGiveItemResult,
  simDoActivityResultSchema,
  type SimDoActivityResult,
} from "./chat-schemas/worlds";

/**
 * Alternate generations browsable on an assistant reply.
 *
 * `provenance` names the narrator model and prompt revision that produced THIS
 * take — the take browser's admin-only attribution label reads it. It is
 * optional twice over: historical takes predate it entirely, and zod strips
 * unknown keys, so leaving it off this schema would silently discard a field the
 * server sends. Malformed ⇒ `undefined` ⇒ no label, never a failed transcript
 * parse.
 */
export const replyTakesSchema = z
  .object({
    takes: arrayOf(
      z.object({
        id: z.string(),
        content: z.string(),
        createdAt: z.string().catch(""),
        provenance: narratorRunProvenanceSchema.optional().catch(undefined),
      }),
    ),
    activeId: z.string().catch(""),
  })
  .catch({ takes: [], activeId: "" });
export type ReplyTakes = z.infer<typeof replyTakesSchema>;

/** One line of a conversation transcript. */
export const chatMessageSchema = z.object({
  id: idSchema,
  role: z.enum(["user", "assistant"]).catch("assistant"),
  content: textOr(""),
  takes: replyTakesSchema,
  /**
   * The row's durable metadata bag, parsed through the SHARED contract rather
   * than a client-side mirror of it: `apps/web/src/contracts` is pure, so the
   * browser reads the column through the same module the server writes it with
   * and the transcript cannot disagree with the row about what was saved.
   *
   * What this buys over the four-field mirror it replaces, which was already
   * per-field lenient: the client can no longer model the column differently from
   * the writer, a world-beat kind reaches the renderer verbatim instead of being
   * rewritten to `traveled`, unknown keys survive the parse (`meta.extra`) so a
   * field a newer deploy writes is not lost to an older tab, and the key stays
   * OPTIONAL below — a required one would make `listOf` drop a meta-less row out
   * of the transcript entirely.
   */
  meta: z
    .unknown()
    // `.optional()` BEFORE the transform: a bare `z.unknown().transform(...)` is a
    // REQUIRED key in zod 4, and `listOf` flatMaps a failed row away — so a payload
    // missing `meta` would make the message vanish from the transcript instead of
    // degrading to an empty bag. The parse itself already treats absent as empty.
    .optional()
    .transform((raw) => parseChatMessageMeta(raw)),
  createdAt: optionalText,
});
export type ChatMessage = z.infer<typeof chatMessageSchema>;

export const chatSummarySchema = z.object({
  id: idSchema,
  title: textOr(""),
  archivedAt: optionalText,
  lastMessageAt: optionalText,
  characterId: optionalId,
  characterName: textOr(""),
  avatarImageId: optionalId,
  lastLine: optionalText,
  /** Regard-band chip, derived server-side from the last-persisted state; null before the first exchange. */
  regardBand: z
    .object({ id: z.string(), label: z.string() })
    .nullable()
    .catch(null),
  /** Mood chip (`EmotionLabel` + intensity), same derivation as the state snapshot; null before the first exchange. */
  emotion: z
    .object({ label: z.string(), intensity: z.number() })
    .nullable()
    .catch(null),
  /**
   * "Has something to say": the character's top open loop, "" when nothing is
   * pending. Pure read-time derivation — no jobs, no
   * push, never the wall clock. Tapping the marker opens the chat and lets them speak
   * about exactly this.
   */
  say: textOr(""),
  /**
   * This conversation is bound to its own simulated world (engine authority is
   * not `legacy_chat`) — so deleting it deletes that world too. Read only by the
   * delete confirm's copy; the row itself renders identically either way.
   */
  isSuccessor: z.boolean().catch(false),
});
export type ChatSummary = z.infer<typeof chatSummarySchema>;

/**
 * Full `GET /api/chats/:chatId` envelope: the transcript plus the chat header
 * (title/archived) and the character card (name, portrait, saved narrator pick) —
 * everything the full-screen conversation page needs in one call.
 */
export const chatRosterMemberSchema = z.object({
  characterId: idSchema,
  name: nameSchema,
  avatarImageId: optionalId,
  sort: z.number().catch(0),
  /** Narrative presence: sharing the scene or away. */
  presence: z.enum(["present", "away"]).catch("present"),
  /** The member's current free-text outfit (state row; "" pre-seed) — the roster's outfit line. */
  outfit: textOr(""),
});
export type ChatRosterMember = z.infer<typeof chatRosterMemberSchema>;

export const chatTranscriptSchema = z.object({
  messages: listOf(chatMessageSchema, "messages"),
  /** Older rows exist beyond this page. */
  hasMore: z.boolean().catch(false),
  /** Keyset cursor for the next older page (`?before=`); null on the last page. */
  nextBefore: z.string().nullable().catch(null),
  chat: z.object({
    id: idSchema,
    title: textOr(""),
    archivedAt: optionalText,
    /** Why the last exchange produced no reply (reply-failure surfacing); null when it replied. */
    lastReplyFailure: chatReplyFailureSchema.nullish().catch(null),
    /**
     * True when the successor engine owns this chat's turns. The composer hides
     * the attachment control + legacy action chips for it — they have no
     * successor semantics yet and the POST refuses them.
     */
    simRouted: z.boolean().catch(false),
    hasAuthoredScenario: z.boolean().optional(),
    activity: chatActivityViewSchema.optional().catch(undefined),
    /**
     * Authoritative UI/server operation policy. Null only when reading an
     * older cached payload; the conversation derives the lane-safe fallback.
     */
    capabilities: chatCapabilityManifestSchema.nullish().catch(null),
  }),
  character: z.object({
    id: idSchema,
    name: nameSchema,
    avatarImageId: optionalId,
    /** The owner's last narrator pick (`characters.chatModel`); "" ⇒ the chat default. */
    chatModel: textOr(""),
  }),
  /** The full roster, sort-ordered (first = primary); [] on legacy payloads. */
  roster: z.array(chatRosterMemberSchema).catch([]),
});
export type ChatTranscript = z.infer<typeof chatTranscriptSchema>;
