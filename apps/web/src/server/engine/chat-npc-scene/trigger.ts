import { npcSceneNarrationSentences, type NpcSceneDigest } from "@/contracts";

// ---------------------------------------------------------------------------
// The trigger (pure)
// ---------------------------------------------------------------------------

/**
 * The trigger's verb-stem lexicon — deliberately BROAD AND SLOPPY, because it
 * controls cost rather than authority and so may use a broader verb-stem list
 * than the floor. Prefix-matched, so `step` covers steps/stepped/
 * stepping. It is a SUPERSET of the frozen floor's withdraw/separate verbs and
 * of every congruence lexicon, so a sentence the floor or the verifiers could
 * act on can never be a trigger miss; the false positives it also admits cost
 * one classifier call, never authority.
 */
const TRIGGER_VERB_STEMS = [
  "approach",
  "back",
  "brush",
  "came",
  "close",
  "come",
  "cross",
  "draw",
  "drew",
  "drift",
  "duck",
  "ease",
  "edge",
  "gentle",
  "guide",
  "held",
  "hold",
  "inch",
  "laid",
  "lay",
  "lean",
  "let",
  "lift",
  "move",
  "pat",
  "place",
  "press",
  "pull",
  "push",
  "put",
  "reach",
  "relax",
  "remove",
  "rest",
  "rise",
  "rose",
  "sat",
  "scoot",
  "set",
  "settle",
  "shift",
  "shrug",
  "sink",
  "sit",
  "slid",
  "slide",
  "slip",
  "squeeze",
  "stand",
  "step",
  "still",
  "stood",
  "take",
  "took",
  "touch",
  "turn",
  "twist",
  "walk",
  "withdraw",
  "wrap",
] as const;

const TRIGGER_VERB_RE = new RegExp(`\\b(?:${TRIGGER_VERB_STEMS.join("|")})`, "iu");
/** Subject pronouns only — the trigger asks who might have ACTED, not who was touched. */
const TRIGGER_PRONOUN_RE = /(?<=^|[^\p{L}'’-])(?:she|he|they)(?=$|[^\p{L}'’-])/iu;

function escapeRegex(token: string): string {
  return token.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
}

/** The first word of a display name, lowercased — how prose usually names her. */
function firstNameOf(name: string): string {
  return (name.trim().split(/\s+/u)[0] ?? "").toLowerCase();
}

/**
 * The cheap deterministic trigger: does any NARRATION sentence of the reply
 * contain a movement/contact verb stem AND name a digest roster member (name,
 * alias, or first name) — or a bare third-person pronoun when the digest has
 * exactly one NPC (or exactly one pre-settle-present NPC, so a sole present
 * body's "she" fires even while an away member sits in the digest)?
 *
 * Roster naming is deliberately presence-AGNOSTIC: previously-away members
 * remain in the digest precisely so an arrival narrated in THIS reply can be
 * classified, and a trigger that required pre-settle presence would miss
 * exactly those replies. Misses
 * are measured — the durable `trigger_miss` tombstone is the metric — and
 * never cause fallback extraction.
 */
export function npcSceneDecisionTriggered(reply: string, digest: NpcSceneDigest): boolean {
  if (digest.npcs.length === 0) return false;
  const tokens = new Set<string>();
  for (const npc of digest.npcs) {
    for (const raw of [npc.name, ...npc.aliases, firstNameOf(npc.name)]) {
      const token = raw.trim().toLowerCase();
      if (token.length > 0) tokens.add(token);
    }
  }
  const alternation = [...tokens]
    .sort((left, right) => right.length - left.length || (left < right ? -1 : 1))
    .map(escapeRegex)
    .join("|");
  const nameRe =
    alternation.length > 0
      ? new RegExp(`(?<=^|[^\\p{L}'’-])(?:${alternation})(?=$|[^\\p{L}'’-])`, "iu")
      : null;
  const presentCount = digest.npcs.filter((npc) => npc.presence === "present").length;
  const soleNpc = digest.npcs.length === 1 || presentCount === 1;
  for (const sentence of npcSceneNarrationSentences(reply)) {
    if (!TRIGGER_VERB_RE.test(sentence.text)) continue;
    if (nameRe !== null && nameRe.test(sentence.text)) return true;
    if (soleNpc && TRIGGER_PRONOUN_RE.test(sentence.text)) return true;
  }
  return false;
}
