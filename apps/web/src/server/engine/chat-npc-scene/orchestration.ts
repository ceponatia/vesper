import { and, eq, inArray } from "drizzle-orm";
import {
  activeContactsOf,
  affordanceSubjectId,
  buildNpcSceneDigest,
  canonicalNpcSceneDigestString,
  diag,
  emptySceneState,
  NPC_SCENE_PLAYER_REF,
  parseNpcSceneDecisionOutput,
  parseSceneState,
  type AffordanceSubjectId,
  type CharacterProfile,
  type ContactEventRef,
  type ContactLifecycleCommit,
  type DiagnosticSink,
  type NpcRef,
  type NpcSceneDecisionParse,
  type NpcSceneDigest,
  type NpcSceneDigestHandles,
  type NpcSceneDigestPresence,
  type NpcSceneReplySpan,
  type PersonaProfile,
  type SceneState,
} from "@/contracts";
import { characterChatMessages, characterChats, characterChatState, db } from "../../db";
import { log } from "../../log";
import { CHAT_CONTACT_PLAYER_SUBJECT } from "../chat-contact/identity";
import {
  applyChatNpcContactEnding,
  chatReplyContactEventRef,
  detectChatNpcContactEnding,
  type ChatNpcContactEnding,
  type ChatNpcEndingCharacter,
} from "../chat-contact-reply";
import { locateChatNpcEndingActionSpan } from "../chat-contact-reply-offsets";
// Keep the public envelope boundary for the classifier-launch tests’ reuse-check mock.
import {
  chatNpcDigestHash,
  chatNpcReplyHash,
  chatNpcSceneHash,
  loadChatNpcSceneDecision,
  recordChatNpcSceneDecision,
  NPC_SCENE_DECISION_MAX_CONTACT_ROWS,
  NPC_SCENE_DECISION_PAYLOAD_VERSION,
  NPC_SCENE_DECISION_PERSISTENCE_CONFLICT,
  type ChatNpcSceneDecisionEnvelope,
  type NpcSceneDecisionAction,
  type NpcSceneDecisionDrop,
  type NpcSceneDecisionMode,
  type NpcSceneDecisionPayload,
  type NpcSceneDecisionStatus,
} from "../chat-npc-scene-envelope";
import { executeNpcSceneDecision, type NpcSceneExecutionMember, type NpcSceneMaterialCut } from "./execute";
import {
  chatContactActionsEnabled,
  chatNpcSceneDecisionsEnabled,
  chatNpcSceneDecisionShadowEnabled,
} from "../prompts/constants";
import {
  type NpcSceneClassifierResult,
  launchNpcSceneClassifier,
  npcSceneDecisionTelemetry,
  NPC_SCENE_DECISION_DEGRADED,
  NPC_SCENE_DECISION_SCHEMA_VERSION,
} from "./classifier";
import { npcSceneDecisionTriggered } from "./trigger";
import { type NpcSceneFloorInput, admitNpcSceneDecision, evaluateNpcSceneDecision } from "./admission";
import { planNeedsMaterialCut, loadNpcSceneMaterialCut } from "./material-cut";

/**
 * THE COMMON NPC REPLY-SCENE DECISION LEG — the shadow wiring:
 * one classifier call per persisted nonempty assistant reply across EVERY
 * included reply kind, an authoritative post-settle presence cut, and NO new
 * authority — shadow evaluates and records, it never changes the scene beyond
 * what the frozen floor already does today.
 *
 * The leg runs in two halves around settlement, matching its execution
 * order ("launch the single classifier call concurrently with normal
 * post-reply settlement; resolution waits for the post-settle cut"):
 *
 * 1. **`beginChatNpcSceneDecision`** — right after nonempty reply persistence,
 *    BEFORE the state fan-out. It runs the reuse check first (an existing
 *    envelope for this assistant message is never reclassified, regardless of
 *    current flags), assembles the compact digest from the PRE-settle cut
 *    (prompt-time roster presence, the scene as the player leg left it, active
 *    contacts, pair proximity), runs the pure trigger, and — when the trigger
 *    fires — launches the ONE classifier call so it races settlement instead
 *    of following it. The ref↔id handle maps stay OUTSIDE the digest: they
 *    ride the handle for resolution and the envelope, never the model.
 *
 * 2. **`finishChatNpcSceneDecision`** — at the settle tail (and on the opening
 *    branch before it returns), the exchange's LAST scene writer. It reloads
 *    everything FRESH — the assistant row and exact reply bytes, the scene
 *    column and story minute, every roster member's persisted presence, and
 *    (only when an admitted contact start will read it) the settled garment
 *    store with per-actor coverage — never reusing the pipeline's stale
 *    `scenario` variable, awaits the classifier, parses slots independently,
 *    runs the four admission gates and the chronology planner, and records ONE
 *    durable envelope through the guarded transaction. The frozen floor's ending
 *    detection runs here too (under `CHAT_CONTACT_ACTIONS`, exactly as it ships
 *    today) and its commits ride the SAME transaction, so the ended projection
 *    and its decision record land atomically.
 *
 *    The one thing it CANNOT reload is what the settle itself did: the caller
 *    hands that in as a `ChatNpcSceneSettleReport` (today, which bodies had their
 *    wardrobe rewritten during this reply — the contact start's chronology veto).
 *
 * **Shadow evaluation is DRY.** An admitted tier-2 candidate is recorded as
 * admitted-but-not-executed (`resolution: "unresolved"`, detail names shadow);
 * no movement commits, no contact starts/updates, no presence-driven endings.
 *
 * **Authority EXECUTES the same admitted plan** (spec delivery steps 4–6;
 * `chat-npc-scene-execute.ts`). Everything up to and including the chronology
 * plan is SHARED — `admitNpcSceneDecision` is the one implementation of the four
 * gates, presence precedence, and the planner, so a shadow measurement and an
 * authority run can never disagree about what was admitted. Only the last step
 * forks: shadow records the plan dry, authority hands it to the executor, whose
 * presence endings, floor endings, movement commits, and contact start/update
 * rows all ride the SAME guarded transaction as the envelope.
 *
 * Every failure is fenced (docs/resilience.md): the leg degrades to "no
 * envelope this exchange" (or a `degraded` tombstone when one is persistable)
 * and never costs the settled reply. Persistence conflicts are the guarded
 * transaction's typed results — a warn diagnostic and nothing else.
 */


// ---------------------------------------------------------------------------
// Mode
// ---------------------------------------------------------------------------

/**
 * Which decision mode this exchange runs under, or `null` for "the leg does
 * not exist" (both flags off ⇒ the legacy reply-side ending block runs
 * byte-identically). Authority wins when both flags are on; note the authority
 * flag is itself effective only with `CHAT_CONTACT_ACTIONS=on`
 * (`chatNpcSceneDecisionsEnabled`).
 */
export function chatNpcSceneDecisionMode(): NpcSceneDecisionMode | null {
  if (chatNpcSceneDecisionsEnabled()) return "authority";
  if (chatNpcSceneDecisionShadowEnabled()) return "shadow";
  return null;
}

// ---------------------------------------------------------------------------
// The pipeline handle: begin (pre-settle) / finish (post-settle)
// ---------------------------------------------------------------------------

/** One roster member as the pipeline hands it in — stable roster order, PRE-settle presence. */
export interface ChatNpcSceneRosterMemberInput {
  readonly characterId: string;
  readonly name: string;
  readonly aliases: readonly string[];
  readonly presence: NpcSceneDigestPresence;
  /**
   * The character sheet, carried for the POST-settle wardrobe resolve a contact
   * start's material read needs (`resolveChatWardrobe`).
   *
   * IDENTITY, not state: a profile is authored library data that a settle cannot
   * change, so carrying it across the two halves is not the stale-`scenario`
   * mistake the finish half exists to avoid. Everything that CAN move — presence,
   * the worn list, the free-text look, the garment store — is reloaded fresh.
   */
  readonly profile: CharacterProfile;
}

export interface BeginChatNpcSceneDecisionInput {
  readonly chatId: string;
  readonly assistantMessageId: string;
  /** The exchange trace (#637) this leg ran under, when the caller has one. */
  readonly traceId?: string;
  /** The persisted reply bytes — settle's `full`, exactly as inserted/updated. */
  readonly reply: string;
  readonly mode: NpcSceneDecisionMode;
  /** The chat owner — whose wardrobe/library the post-settle garment resolve loads from. */
  readonly ownerId: string;
  readonly roster: readonly ChatNpcSceneRosterMemberInput[];
  /**
   * The player's persona sheet, when the chat has one — the wardrobe pool the
   * player's own worn ids resolve against. Absent (the bare account-name rung) ⇒
   * the player has no modelled clothes, and a start targeting them reads bare.
   */
  readonly playerPersona?: PersonaProfile;
  /** The PRE-settle scene — the digest's source cut (the scene as the player leg left it). */
  readonly scene: SceneState;
  readonly sink?: DiagnosticSink;
}

interface LiveRosterMember extends ChatNpcSceneRosterMemberInput {
  readonly subjectId: AffordanceSubjectId;
}

/**
 * The leg's between-halves state. `noop` is a first-class answer ("an envelope
 * already stands — never reclassify"), distinct from a thrown `begin` failure,
 * so the pipeline can tell "the leg owns this reply and has nothing to do"
 * from "the leg failed to launch and the legacy block should run".
 */
export type ChatNpcSceneDecisionHandle =
  | { readonly kind: "noop" }
  | {
      readonly kind: "live";
      readonly chatId: string;
      readonly assistantMessageId: string;
      readonly mode: NpcSceneDecisionMode;
      readonly ownerId: string;
      readonly reply: string;
      readonly digest: NpcSceneDigest;
      readonly handles: NpcSceneDigestHandles;
      readonly digestHash: string;
      readonly roster: readonly LiveRosterMember[];
      readonly playerPersona?: PersonaProfile;
      readonly triggered: boolean;
      readonly classifier: Promise<NpcSceneClassifierResult> | null;
      readonly sink?: DiagnosticSink;
    };

/**
 * What the SETTLE knew and the post-settle reload cannot recover — handed to the
 * finish half as the exchange's own report on itself.
 *
 * One field so far, and it is a signal only the writer has: which bodies had
 * their wardrobe authoritatively rewritten during this reply. The post-settle
 * store shows the FINAL clothes and says nothing about when they changed, so the
 * settle closure (which member outfit folds, the primary/player outfit folds, and
 * the ensemble garment reconcile ran) is the only place that answer exists.
 * The opening branch passes an empty set: an opening beat has no player act, no
 * archivist, and therefore no wardrobe write at all.
 */
export interface ChatNpcSceneSettleReport {
  readonly wardrobeChanged: ReadonlySet<AffordanceSubjectId>;
}

/** The settle report for a branch that wrote no wardrobe — the opening beat's. */
export function emptyChatNpcSceneSettleReport(): ChatNpcSceneSettleReport {
  return { wardrobeChanged: new Set<AffordanceSubjectId>() };
}

/**
 * The pre-settle half: reuse check → digest assembly → trigger → (maybe)
 * classifier launch. Runs right after nonempty reply persistence, BEFORE the
 * state fan-out, so the classifier races settlement.
 *
 * The reuse check comes FIRST — before any classifier spend — and an existing
 * envelope is never reclassified, whatever the current flags say. An existing
 * envelope whose `reply_hash` does not match the persisted bytes is a foreign
 * tombstone the
 * retake prune should have removed: it files a warn and the leg still does
 * nothing, because a second opinion under the same key would only die on
 * predicate 3.
 */
export async function beginChatNpcSceneDecision(
  input: BeginChatNpcSceneDecisionInput,
): Promise<ChatNpcSceneDecisionHandle> {
  const existing = await loadChatNpcSceneDecision(input.chatId, input.assistantMessageId, input.sink);
  if (existing !== null) {
    if (existing.replyHash !== chatNpcReplyHash(input.reply)) {
      input.sink?.push(
        diag(
          "warn",
          NPC_SCENE_DECISION_PERSISTENCE_CONFLICT,
          "an envelope under this reply's key carries a different reply hash; not reclassifying",
          {
            path: "chat_npc_scene_decisions",
            context: { chatId: input.chatId, assistantMessageId: input.assistantMessageId },
          },
        ),
      );
    }
    return { kind: "noop" };
  }

  const roster: LiveRosterMember[] = input.roster.map((member) => ({
    ...member,
    subjectId: affordanceSubjectId(member.characterId),
  }));
  // The digest, from the PRE-settle cut. Contacts with a non-body target can
  // never be tier-2 update material (the update ref law requires two bodies),
  // so they are omitted before the builder rather than half-described to it.
  const build = buildNpcSceneDigest({
    playerSubjectId: CHAT_CONTACT_PLAYER_SUBJECT,
    roster: roster.map((member) => ({
      subjectId: member.subjectId,
      name: member.name,
      aliases: member.aliases,
      presence: member.presence,
    })),
    contacts: activeContactsOf(input.scene.contacts).flatMap((contact) =>
      contact.target.kind !== "body"
        ? []
        : [
            {
              contactId: contact.contactId,
              actorSubjectId: contact.actorId,
              actionKind: contact.actionKind,
              sourceSubjectId: contact.source.subjectId,
              sourceLocationId: contact.source.locationId,
              targetSubjectId: contact.target.subjectId,
              targetLocationId: contact.target.locationId,
            },
          ],
    ),
    proximity: input.scene.proximity.map((relation) => ({
      aSubjectId: relation.subjectId,
      bSubjectId: relation.otherId,
      band: relation.band.value,
    })),
  });
  // Hashed over the digest's OWN canonical serialization (the versioned
  // `npc_scene_digest_v1:` string), so two semantically identical digests —
  // however assembled — fingerprint identically.
  const digestHash = chatNpcDigestHash(canonicalNpcSceneDigestString(build.digest));

  const triggered = npcSceneDecisionTriggered(input.reply, build.digest);
  const classifier = triggered
    ? launchNpcSceneClassifier({
        chatId: input.chatId,
        assistantMessageId: input.assistantMessageId,
        traceId: input.traceId,
        digest: build.digest,
        reply: input.reply,
        ...(input.sink === undefined ? {} : { sink: input.sink }),
      })
    : null;

  return {
    kind: "live",
    chatId: input.chatId,
    assistantMessageId: input.assistantMessageId,
    mode: input.mode,
    ownerId: input.ownerId,
    reply: input.reply,
    digest: build.digest,
    handles: build.handles,
    digestHash,
    roster,
    ...(input.playerPersona === undefined ? {} : { playerPersona: input.playerPersona }),
    triggered,
    classifier,
    ...(input.sink === undefined ? {} : { sink: input.sink }),
  };
}

/** The floor rows' payload references — the same whole-list sequence rule `chatContactEventRowsFor` applies. */
function contactRowRefsFor(
  commits: readonly ContactLifecycleCommit[],
  eventRef: ContactEventRef,
): { eventRef: string; sequence: number }[] {
  return commits.flatMap((commit, index) =>
    commit.kind === "contact_continued" ? [] : [{ eventRef, sequence: index }],
  );
}

/**
 * The post-settle half. Fenced whole: any throw degrades to "no envelope this
 * exchange" with a log line, never a failed reply.
 *
 * `settle` is the exchange's report on its own writes — the wardrobe-change veto
 * set, which no reload can recover (see `ChatNpcSceneSettleReport`).
 */
export async function finishChatNpcSceneDecision(
  handle: ChatNpcSceneDecisionHandle,
  settle: ChatNpcSceneSettleReport,
): Promise<void> {
  if (handle.kind === "noop") return;
  try {
    await finishLive(handle, settle);
  } catch (error) {
    log.error("engine.chat", "npc scene decision leg failed", {
      chatId: handle.chatId,
      assistantMessageId: handle.assistantMessageId,
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

async function finishLive(
  handle: Extract<ChatNpcSceneDecisionHandle, { kind: "live" }>,
  settle: ChatNpcSceneSettleReport,
): Promise<void> {
  const sink = handle.sink;

  // --- The authoritative post-settle cut: reload FRESH ----------------------
  // Never the pipeline's stale `scenario` variable: `finalizeChatState`, the
  // ensemble member settle, and the garment reconcile all wrote state since
  // the digest was cut, and the projection the CAS must guard is the COLUMN.
  const [assistantRow] = await db()
    .select({ role: characterChatMessages.role, content: characterChatMessages.content })
    .from(characterChatMessages)
    .where(
      and(
        eq(characterChatMessages.id, handle.assistantMessageId),
        eq(characterChatMessages.chatId, handle.chatId),
      ),
    )
    .limit(1);
  if (assistantRow === undefined || assistantRow.role !== "assistant" || assistantRow.content !== handle.reply) {
    // The bytes the trigger and classifier read are gone (deleted or rewritten
    // mid-settle) — a decision about them would be a decision about nothing,
    // and predicate 1 would refuse it anyway. Warn and record nothing.
    sink?.push(
      diag(
        "warn",
        NPC_SCENE_DECISION_PERSISTENCE_CONFLICT,
        "assistant reply missing or changed at the post-settle cut; no decision recorded",
        {
          path: "chat_npc_scene_decisions",
          context: { chatId: handle.chatId, assistantMessageId: handle.assistantMessageId },
        },
      ),
    );
    return;
  }

  const [chatRow] = await db()
    .select({ scene: characterChats.scene, clockMinutes: characterChats.clockMinutes })
    .from(characterChats)
    .where(eq(characterChats.id, handle.chatId))
    .limit(1);
  if (chatRow === undefined) return; // the chat vanished mid-settle — nothing to record against
  const rawScene: unknown = chatRow.scene ?? null;
  // The raw column is the CAS's expected base; the parsed value is what the
  // evaluation reads. A healthy stored scene round-trips byte-stably (the
  // canonical constructor ordering); a scene the parser had to HEAL will fail
  // the CAS as `stale_scene` — a warn and nothing else, which is the right
  // answer for a column in that state.
  const baseScene = rawScene === null ? emptySceneState() : parseSceneState(rawScene, sink);
  const expectedBase = rawScene === null ? null : baseScene;
  // The post-settle story minute, truncated ONCE for the whole envelope.
  const storyMinute = Math.max(0, Math.trunc(chatRow.clockMinutes));

  // Post-settle presence — the authoritative cut. A roster member without a
  // persisted state row (a first opening beat, an unsettled ensemble member)
  // falls back to the pre-settle presence the digest carried: the settle that
  // just ran is the only writer that could have changed it.
  const characterIds = handle.roster.map((member) => member.characterId);
  const presenceRows =
    characterIds.length > 0
      ? await db()
          .select({ characterId: characterChatState.characterId, presence: characterChatState.presence })
          .from(characterChatState)
          .where(
            and(eq(characterChatState.chatId, handle.chatId), inArray(characterChatState.characterId, characterIds)),
          )
      : [];
  const presenceById = new Map(presenceRows.map((row) => [row.characterId, row.presence]));
  const presentMembers = handle.roster.filter(
    (member) => (presenceById.get(member.characterId) ?? member.presence) === "present",
  );
  const presentNpcRefs: NpcRef[] = presentMembers.flatMap((member) => {
    const ref = handle.handles.refBySubjectId.get(member.subjectId);
    return ref !== undefined && ref !== NPC_SCENE_PLAYER_REF ? [ref] : [];
  });

  // --- The frozen floor keeps its authority ---------------------------------
  // Detection runs exactly as the legacy reply-side block runs it today, gated
  // on CHAT_CONTACT_ACTIONS alone: the floor ships under that flag, and a
  // shadow flag must never grant (or revoke) contact authority. Its commits
  // ride the decision envelope's guarded transaction below instead of
  // `appendChatContactEventsWithScene`, so the ended projection and the decision
  // record land atomically.
  //
  // The FOLD is where the modes part. In shadow (and floor-only) mode it happens
  // right here, against the base scene, exactly as at HEAD. In authority mode it
  // is deferred to the executor, which applies it at the ending's CHRONOLOGICAL
  // position — that deferral is the whole reason the composite departure can
  // read a distance from the scene before the contact that licensed it ends.
  const authority = handle.mode === "authority" && chatContactActionsEnabled();
  const eventRef = chatReplyContactEventRef(handle.assistantMessageId);
  let ending: ChatNpcContactEnding | null = null;
  let floorSpan: NpcSceneReplySpan | null = null;
  let floorSubjectRef: NpcRef | null = null;
  let floorInput: NpcSceneFloorInput | null = null;
  let commits: readonly ContactLifecycleCommit[] = [];
  let nextScene = baseScene;
  if (chatContactActionsEnabled()) {
    const characters: ChatNpcEndingCharacter[] = presentMembers.map((member) => ({
      subjectId: member.subjectId,
      name: member.name,
      aliases: member.aliases,
    }));
    ending = detectChatNpcContactEnding({ reply: handle.reply, characters });
    if (ending !== null) {
      if (!authority) {
        const ended = applyChatNpcContactEnding({
          scene: baseScene,
          ending,
          eventRef,
          storyTime: storyMinute,
          ...(sink === undefined ? {} : { sink }),
        });
        commits = ended.commits;
        if (commits.length > 0) nextScene = ended.scene;
      }
      floorSpan = locateChatNpcEndingActionSpan({ reply: handle.reply, characters, ending });
      const subjectRef = handle.handles.refBySubjectId.get(ending.subjectId);
      floorSubjectRef = subjectRef !== undefined && subjectRef !== NPC_SCENE_PLAYER_REF ? subjectRef : null;
      if (!authority) {
        floorInput = {
          reason: ending.reason,
          subjectRef: floorSubjectRef,
          span: floorSpan,
          rows: contactRowRefsFor(commits, eventRef),
          committed: commits.length > 0,
        };
      }
    }
  }

  // --- Classifier outcome → status ------------------------------------------
  // `trigger_miss`, `degraded`, and `evaluated` are all durable tombstones.
  // The status names the CLASSIFIER's fate; the floor's half rides whichever
  // status the reply earned, because its authority predates this leg.
  const absentParse: NpcSceneDecisionParse = {
    status: "parsed",
    movement: { status: "absent" },
    contact: { status: "absent" },
  };
  let status: NpcSceneDecisionStatus;
  let parse: NpcSceneDecisionParse = absentParse;
  let telemetry: NpcSceneDecisionPayload["telemetry"] = { model: "", latencyMs: 0, timedOut: false };
  if (!handle.triggered || handle.classifier === null) {
    status = "trigger_miss";
  } else {
    // The wait, measured around the await itself: the call was launched before
    // settlement, so what the exchange PAID in latency is the remainder the
    // finish half still had to block for — usually near zero, and the honest
    // answer to "what did the leg add?" that the call's own latency cannot give.
    const waitedFrom = Date.now();
    const result = await handle.classifier;
    telemetry = npcSceneDecisionTelemetry(result, Date.now() - waitedFrom);
    if (result.degraded) {
      status = "degraded";
      sink?.push(
        diag(
          "warn",
          NPC_SCENE_DECISION_DEGRADED,
          result.timedOut
            ? "reply-scene classifier timed out; recording a degraded tombstone"
            : "reply-scene classifier degraded; recording a degraded tombstone",
          { path: "npc_scene_decision", context: { timedOut: result.timedOut } },
        ),
      );
    } else {
      const parsed = parseNpcSceneDecisionOutput(handle.digest, result.raw);
      if (parsed.status === "malformed_envelope") {
        // No slots to save — "malformed output" is a degraded tombstone by
        // ruling; the issues live in the diagnostic, the payload stays
        // empty-slotted.
        status = "degraded";
        sink?.push(
          diag("warn", NPC_SCENE_DECISION_DEGRADED, "classifier output envelope malformed; recording a degraded tombstone", {
            path: "npc_scene_decision",
            context: { issues: [...parsed.issues] },
          }),
        );
      } else {
        status = "evaluated";
        parse = parsed;
      }
    }
  }

  // --- Evaluate: dry in shadow, EXECUTED in authority -----------------------
  // Admission and planning are shared; only the last step forks. In authority
  // mode the executor owns presence integration, the ordered walk, and every
  // commit, and its final scene becomes the CAS's `next` — so the presence
  // endings, the floor's endings, and the tier-2 movement are one atomic write
  // with the envelope that explains them.
  let slots: NpcSceneDecisionPayload["slots"];
  let actions: readonly NpcSceneDecisionAction[];
  let drops: readonly NpcSceneDecisionDrop[];
  if (authority) {
    const admission = admitNpcSceneDecision({
      reply: handle.reply,
      digest: handle.digest,
      presentNpcRefs,
      parse,
      floor:
        ending === null || floorSpan === null
          ? null
          : { reason: ending.reason, subjectRef: floorSubjectRef, span: floorSpan },
      ...(sink === undefined ? {} : { sink }),
    });
    // EVERY roster member, with the post-settle answer — the away ones are the
    // whole point: presence precedence ends their contacts before any proposal
    // resolves, and a member the roster never listed cannot be rescued at all.
    const presentIds = new Set(presentMembers.map((member) => member.characterId));
    const roster: NpcSceneExecutionMember[] = handle.roster.map((member) => ({
      subjectId: member.subjectId,
      present: presentIds.has(member.characterId),
    }));
    // The POST-settle garment cut, loaded only when an admitted start will read
    // it. Fenced separately from the leg's outer catch: a wardrobe this cut could
    // not load must cost the start its material (silence), never the movement
    // authority and the envelope beside it.
    let material: NpcSceneMaterialCut = new Map();
    if (planNeedsMaterialCut(admission.plan)) {
      try {
        material = await loadNpcSceneMaterialCut(handle);
      } catch (error) {
        log.error("engine.chat", "npc scene decision material cut failed", {
          chatId: handle.chatId,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
    const execution = executeNpcSceneDecision({
      reply: handle.reply,
      scene: baseScene,
      plan: admission.plan,
      floor: ending === null ? null : { ending, subjectRef: floorSubjectRef, span: floorSpan },
      roster,
      handles: handle.handles,
      eventRef,
      storyMinute,
      material,
      wardrobeChanged: settle.wardrobeChanged,
      ...(sink === undefined ? {} : { sink }),
    });
    slots = admission.slots;
    actions = execution.actions;
    drops = [...admission.drops, ...execution.drops];
    commits = execution.commits;
    nextScene = execution.scene;
  } else {
    const evaluation = evaluateNpcSceneDecision({
      reply: handle.reply,
      digest: handle.digest,
      presentNpcRefs,
      parse,
      floor: floorInput,
      ...(sink === undefined ? {} : { sink }),
    });
    slots = evaluation.slots;
    actions = evaluation.actions;
    drops = evaluation.drops;
  }

  const payload: NpcSceneDecisionPayload = {
    version: NPC_SCENE_DECISION_PAYLOAD_VERSION,
    slots,
    actions: [...actions],
    drops: [...drops],
    // Every ledger row this decision writes, in row order — the presence
    // endings' rows included, because they ride the same event ref and the same
    // transaction as the floor's. Sliced to the payload's cap: an over-cap list
    // would degrade the whole payload on read, and the ledger rows themselves
    // are the authoritative record either way.
    contactRows: contactRowRefsFor(commits, eventRef).slice(0, NPC_SCENE_DECISION_MAX_CONTACT_ROWS),
    telemetry,
  };
  const envelope: ChatNpcSceneDecisionEnvelope = {
    replyHash: chatNpcReplyHash(handle.reply),
    // "" on a trigger miss — the column convention for "no digest was spent on
    // this reply" (the digest was assembled, but no classifier ever read it).
    digestHash: status === "trigger_miss" ? "" : handle.digestHash,
    schemaVersion: NPC_SCENE_DECISION_SCHEMA_VERSION,
    mode: handle.mode,
    storyMinute,
    status,
    baseSceneHash: chatNpcSceneHash(baseScene),
    resultSceneHash: chatNpcSceneHash(nextScene),
    payload,
  };

  // The guarded transaction: envelope + the floor's rows + the scene CAS,
  // atomically. Conflict outcomes are typed results the module itself files as
  // `npc_scene_decision.persistence_conflict` warns — a stale scene or a lost
  // race in shadow is a warn and NOTHING else, never a throw into the
  // exchange (docs/resilience.md §2).
  await recordChatNpcSceneDecision({
    chatId: handle.chatId,
    assistantMessageId: handle.assistantMessageId,
    envelope,
    contact: { guardMessageId: handle.assistantMessageId, eventRef, commits },
    scene: { expectedBase, next: nextScene },
    ...(sink === undefined ? {} : { sink }),
  });
}
