import {
  resolveIntimatePreference,
  type IntimateAction,
  type IntimateProfile,
  type IntimateRole,
} from "../contracts/intimate";

/** Project one participant's evidence for ONE action, role and partner, never a partner's sheet. */
export interface IntimateMoment {
  profile?: IntimateProfile;
  action: IntimateAction;
  role: IntimateRole;
  npcAdult: boolean;
  partnerAdult: boolean;
  traits: Partial<Record<"confidence" | "guardedness" | "dominance" | "inhibition" | "composure"
    | "warmth" | "agreeableness" | "libido" | "playfulness" | "directness", number>>;
  trigger: "request" | "disclosure" | "pause" | "cue" | "change";
  privacy: boolean;
  feasible: boolean;
  ongoing?: boolean;
  occupied?: boolean;
  withdrawn?: boolean;
  boundary?: boolean;
  pending?: boolean;
  refused?: boolean;
  knownInterest?: boolean;
  familiar?: boolean;
  sharedCue?: boolean;
  experience?: "positive" | "negative";
  usualLead?: "lead" | "follow" | "share";
  wish?: "yes" | "no";
  attraction?: boolean;
  relationship?: "close" | "hostile";
  mood?: "relaxed" | "distressed";
  tired?: boolean;
  aroused?: boolean;
}

export interface IntimateChoice {
  decision: "continue" | "adjust" | "initiate" | "invite" | "ask" | "accept" | "conditional"
    | "redirect" | "alternative" | "hesitate" | "decline" | "stop";
  cue: "clear" | "quiet" | "playful" | "teasing" | "warm" | "plain";
  lead?: "lead" | "follow" | "share";
  condition?: "privacy" | "position" | "rest";
}

type Preference = NonNullable<ReturnType<typeof resolveIntimatePreference>>;

// Tuning hypotheses using the app registry's outer thirds. Traits break distinct ties,
// never add together into an aggregate permission or enthusiasm score.
function high(value = 0): boolean { return value > 33; }
function low(value = 0): boolean { return value < -33; }

function expression(m: IntimateMoment): IntimateChoice["cue"] {
  const t = m.traits;
  if (high(t.playfulness)) return high(t.directness) ? "playful" : "teasing";
  if (high(t.directness)) return "clear";
  if (m.experience === "positive" && high(t.warmth)) return "warm";
  if (high(t.inhibition) || low(t.confidence) || low(t.composure)) return "quiet";
  return "plain";
}

function guidance(m: IntimateMoment, p: Preference) {
  const dominance = m.traits.dominance;
  return p.lead ?? m.usualLead ?? (high(dominance) ? "lead" : low(dominance) ? "follow" : "share");
}

function answer(m: IntimateMoment, p: Preference): IntimateChoice {
  const cue = expression(m);
  if (m.experience === "negative" && m.wish !== "yes") return { decision: "hesitate", cue };
  if (p.disposition === "curious" && m.wish !== "yes") return { decision: "ask", cue };
  if (p.disposition === "indifferent" && m.wish !== "yes") {
    return { decision: high(m.traits.warmth) ? "alternative" : "redirect", cue };
  }
  if (p.disposition === "accommodating" && m.wish !== "yes" &&
    !(m.relationship === "close" || m.experience === "positive" || high(m.traits.agreeableness))) {
    return { decision: "hesitate", cue };
  }
  return { decision: "accept", cue, lead: guidance(m, p) };
}

function volunteers(m: IntimateMoment, p: Preference): boolean {
  if (!m.knownInterest || m.pending || m.occupied || m.experience === "negative" ||
    m.attraction === false || p.initiation === "wait") return false;
  const cue = m.trigger === "cue" && m.sharedCue === true;
  if (m.trigger !== "pause" && !cue) return false;
  const t = m.traits;
  const motivated = m.wish === "yes" || p.disposition === "enjoying" || p.disposition === "enthusiastic"
    || (p.disposition === "accommodating" && m.relationship === "close" && high(t.warmth))
    || (p.disposition === "curious" && p.motivation === "explore" && m.familiar)
    || (p.motivation === "partner" && m.relationship === "close" && high(t.agreeableness));
  if (!motivated) return false;
  if (p.initiation === "cue") return cue;
  if (p.initiation === "volunteer") return true;
  if (cue && (m.familiar || m.experience === "positive")) return true;
  if (high(t.guardedness) || high(t.inhibition) || low(t.confidence)) return false;
  return high(t.confidence) || (m.familiar === true && m.attraction === true &&
    (m.mood === "relaxed" || (m.aroused === true && high(t.libido))));
}

/** A decision about the named candidate. No branch performs contact or supplies a player's answer. */
export function resolveIntimateChoice(m: IntimateMoment): IntimateChoice | undefined {
  if (m.npcAdult !== true || m.partnerAdult !== true) return undefined;
  const p = resolveIntimatePreference(m.profile, m.action, m.role);
  const stay: IntimateChoice = { decision: "continue", cue: "plain" };
  const stop: IntimateChoice = { decision: "stop", cue: "clear" };
  const decline: IntimateChoice = { decision: "decline", cue: "clear" };
  const request = m.trigger === "request";
  if (p && m.trigger === "disclosure" && !m.ongoing) {
    if (p.acceptance === "rejecting") return { decision: "redirect", cue: "clear" };
    if (p.acceptance === "accepting") return { decision: "continue", cue: "warm" };
    return { decision: "hesitate", cue: expression(m) };
  }
  if (m.withdrawn || m.boundary || p?.boundary || m.refused || m.wish === "no") {
    return m.ongoing ? stop : request ? decline : stay;
  }
  if (!p) return m.ongoing ? stop : request ? { decision: "hesitate", cue: "plain" } : stay;
  if (p.disposition === "repulsed" || p.disposition === "uncomfortable" ||
      m.relationship === "hostile" || m.mood === "distressed") {
    return m.ongoing ? stop : request ? decline : stay;
  }
  const condition = m.tired ? "rest" : !m.privacy && p.privateOnly !== false ? "privacy"
    : !m.feasible ? "position" : undefined;
  if (condition && m.ongoing) return stop;
  if (m.ongoing) {
    if (m.experience === "negative") return stop;
    return { decision: m.trigger === "change" ? "adjust" : "continue", cue: expression(m) };
  }
  // A general like is reason to discuss an unfamiliar variation, never a blanket yes.
  const specific = m.profile?.overrides?.some(rule =>
    rule.action === m.action && (!rule.role || rule.role === m.role) && rule.disposition !== undefined);
  if (!specific && !m.experience && m.wish !== "yes"
    && (p.disposition === "enjoying" || p.disposition === "enthusiastic")) {
    return request ? { decision: "ask", cue: expression(m) } : stay;
  }
  if (request) {
    const response = answer(m, p);
    return condition && response.decision === "accept"
      ? { decision: "conditional", condition, cue: "clear" } : response;
  }
  if (condition) return stay;
  if (!volunteers(m, p)) return stay;
  return { decision: m.trigger === "cue" ? "invite" : "initiate", cue: expression(m), lead: guidance(m, p) };
}
