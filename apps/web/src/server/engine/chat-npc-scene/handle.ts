import type {
  AffordanceSubjectId,
  CharacterProfile,
  DiagnosticSink,
  NpcSceneDigest,
  NpcSceneDigestHandles,
  NpcSceneDigestPresence,
  PersonaProfile,
  SceneState,
} from "@/contracts";
import type { NpcSceneClassifierResult } from "./classifier";
import type { NpcSceneDecisionMode } from "./payload";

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

export interface LiveRosterMember extends ChatNpcSceneRosterMemberInput {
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
