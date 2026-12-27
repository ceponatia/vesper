import { resolveIntimatePreference, type IntimateProfile } from "@vesper/simulation-core/contracts/intimate";
import { resolveIntimateChoice, type IntimateChoice } from "@vesper/simulation-core/intimate";
import {
  advanceIntimateHistory, canStartIntimateAction, intimateObservation, intimatePerspective,
  type IntimateEvent,
} from "@vesper/simulation-core/intimate-history";
import { initialActivity, type ActivityLine, type ChatActivityReceipt, type ChatActivityView } from "@/contracts/turns/chat-intimate";
import type { ChatIntimateFacts } from "./chat-intimate-facts";
import type { ActivityContext } from "./chat-activity-context";

type Receipt = ChatActivityReceipt;
type Focus = Receipt["focus"];

export interface ActivityTurn {
  npc: string;
  partner: string;
  guard: string;
  profile?: IntimateProfile;
  partnerProfile?: IntimateProfile;
  facts: ChatIntimateFacts;
  line?: ActivityLine;
  /** A gap in the transcript, an absent participant or lost scene support. */
  reset: boolean;
  present: boolean;
  withdrawal: boolean;
  previous?: Receipt;
  /** When supplied, a pause only marks the timing of the decision. */
  context?: ActivityContext;
}

export function activityBoundary(t: Pick<ActivityTurn, "profile" | "partnerProfile">, focus: Focus) {
  const action = focus === "sniff" ? "action.sniff_feet" : "action.footjob";
  return resolveIntimatePreference(t.profile, action, focus === "sniff" ? "recipient" : "actor")?.boundary === true ||
    resolveIntimatePreference(t.partnerProfile, action, focus === "sniff" ? "actor" : "recipient")?.boundary === true;
}

export function activityOpen(r: Receipt) {
  const phase = r[r.focus].phase;
  return phase === "pending" || phase === "agreed" || phase === "underway";
}

/** Expire authority without attributing a refusal to either participant. */
export function expireActivity(r: Receipt): Receipt {
  const h = r[r.focus];
  if (!activityOpen(r)) return { ...r, sources: {}, seated: false };
  return {
    ...r, sources: {}, seated: false, result: "stop", cue: undefined, lead: undefined, scent: undefined,
    [r.focus]: advanceIntimateHistory(h, {
      ...h.scope, revision: h.revision, by: h.scope.actor, adults: true, boundary: true, kind: "recheck",
    }),
  };
}

/** Called only for an eligible, identified pair under the chat exchange lock. */
export function prepareActivity(t: ActivityTurn): Receipt {
  const { partner, npc, line, facts, guard } = t;
  const prior = t.previous ?? initialActivity(partner, npc, guard);
  const open = activityOpen(prior);
  const focus = open ? prior.focus : line === "footjob" ? "footjob" : "sniff";
  const h = prior[focus];
  const seated = t.present && (t.context ? !!t.context.support && !!t.context.close : line === "pause" || (!t.reset && prior.seated));
  const access = {
    supported: t.context ? !!t.context.support : seated, withinReach: t.context ? !!t.context.close : seated,
    feetBare: facts.feetBare, conflict: facts.occupied, scent: facts.scent,
  };
  const boundary = activityBoundary(t, focus);
  const r: Receipt = {
    guard, line, focus, sniff: prior.sniff, footjob: prior.footjob, seated, disclosure: prior.disclosure,
    sources: seated || open ? { ...prior.sources } : {}, result: "idle",
  };
  const finish = (result: Receipt["result"], choice?: IntimateChoice): Receipt => {
    r.result = result;
    if (!activityOpen(r)) r.sources = r.seated && prior.sources.pause ? { pause: prior.sources.pause } : {};
    if (line === "pause" && r.seated) r.sources.pause = guard;
    if ((result === "accept" || result === "conditional") && (line === "ask" || line === "footjob" || line === "yes")) {
      r.sources[line] = guard;
    }
    if (result === "start") r.sources.start = guard;
    if (choice) {
      r.cue = choice.cue;
      r.lead = choice.lead;
    }
    if (r.sniff.phase === "underway") r.scent = intimateObservation(r.sniff, partner, access)?.scent;
    return r;
  };
  type Step = Exclude<IntimateEvent["kind"], "reflect" | "condition">;
  function apply(by: string, step: Step | { condition: NonNullable<IntimateChoice["condition"]> }) {
    const current = r[focus];
    const base = { ...current.scope, revision: current.revision, by, adults: true, boundary, access };
    r[focus] = advanceIntimateHistory(current, typeof step === "string"
      ? { ...base, kind: step }
      : { ...base, kind: "condition", condition: step.condition });
  }

  if (open && t.withdrawal) {
    apply(partner, h.phase === "pending" && h.proposer === npc ? "decline" : "withdraw");
    r.seated = false;
    return finish("stop");
  }
  if (open && (t.reset || !t.present || boundary || facts.occupied || !t.profile)) {
    // Loss of reliable context closes the moment without inventing a personal refusal.
    return expireActivity(r);
  }
  if (!t.present || t.withdrawal || facts.occupied) {
    r.seated = false;
    return finish(line ? "wait" : "idle");
  }
  const request = line === "ask" || line === "footjob";
  const renewing = h.phase === "pending" && h.condition && h.proposer === partner && request
    && ((line === "footjob") === (focus === "footjob"));
  const check = h.phase === "agreed" || (h.phase === "pending" && h.proposer === npc && line === "yes");
  const perspective = intimatePerspective(h, npc);
  const choice = resolveIntimateChoice({
    ...facts, ...perspective,
    // A fresh request from the player can retract only their own prior refusal.
    refused: request ? (focus === "sniff" ? h.recipient : h.actor).refused : perspective?.refused,
    profile: t.profile, role: focus === "sniff" ? "recipient" : "actor", action: h.scope.action,
    npcAdult: true, partnerAdult: true, boundary,
    trigger: check || request ? "request" : line === "disclose" ? "disclosure" : line === "pause" ? "pause" : "change",
    privacy: t.context ? !!t.context.privacy : seated,
    // The second activity is a discussion only. There is no transition to physical onset.
    feasible: !facts.occupied && (focus === "footjob" ? !!t.context || seated : canStartIntimateAction(h.scope.action, access)),
  });
  if (!choice) return finish("wait");
  if (h.phase === "underway") {
    apply(npc, "recheck");
    if (r[focus].phase !== "underway") return finish("stop");
    if (choice.decision === "stop") {
      apply(npc, "withdraw");
      if (facts.mood === "distressed") {
        const ended = r[focus];
        r[focus] = advanceIntimateHistory(ended, {
          ...ended.scope, by: npc, adults: true, revision: ended.revision,
          boundary, kind: "reflect", experience: "negative",
        });
      }
      return finish("stop");
    }
    if (line === "finish") {
      apply(partner, "complete");
      return finish("finish");
    }
    return finish("continue", choice);
  }
  if (check) {
    if (choice.decision !== "accept") {
      apply(npc, "withdraw");
      return finish("stop");
    }
    if (line === "yes" && h.phase === "pending") {
      apply(partner, "agree");
      return finish("accept", choice);
    }
    if (line === "start" && focus === "sniff") {
      apply(partner, "begin");
      if (r.sniff.phase === "underway") return finish("start", choice);
    }
    if (line === "finish" && focus === "footjob") {
      return expireActivity(r);
    }
    return finish("wait");
  }
  if (open && !renewing) return finish("wait");
  if (line === "disclose") {
    apply(partner, "disclose");
    r.disclosure = guard;
    return finish(choice.decision === "redirect" ? "redirect" : choice.decision === "hesitate" ? "hesitate" : "acknowledge", choice);
  }
  if (request) {
    if (boundary || choice.decision === "decline") {
      if (!boundary) apply(partner, "propose");
      const ownLimit = resolveIntimatePreference(t.profile, h.scope.action, focus === "sniff" ? "recipient" : "actor")?.boundary;
      if (boundary && !ownLimit) return finish("wait");
      apply(npc, "decline");
      return finish("decline", choice);
    }
    if (choice.decision === "accept" || choice.decision === "conditional") {
      apply(partner, "propose");
      if (r[focus] === h) return finish("wait");
      if (choice.condition) {
        apply(npc, { condition: choice.condition });
        return finish("conditional", choice);
      }
      apply(npc, "agree");
      return finish("accept", choice);
    }
    if (choice.decision === "ask" || choice.decision === "alternative" || choice.decision === "redirect") {
      return finish(choice.decision, choice);
    }
    return finish("hesitate", choice);
  }
  if (choice.decision === "initiate" || choice.decision === "invite") {
    apply(npc, "propose");
    if (r[focus] !== h) return finish("offer", choice);
  }
  return finish(line && line !== "pause" ? "wait" : "idle");
}

const resultDirection = {
  acknowledge: "Acknowledge what the player shared. No invitation or agreement.",
  redirect: "Redirect the conversation without agreeing.",
  ask: "Ask for guidance. Leave the request unanswered.",
  hesitate: "Show hesitation. No agreement.",
  offer: "Make one invitation. Leave the answer entirely to the player.",
  accept: "Express agreement to this proposal only. Wait for a separate start.",
  conditional: "State the unmet condition. A fresh request and answer are necessary.",
  decline: "Decline clearly. Do not negotiate or repeat the request.",
  alternative: "Suggest a different, non-intimate option. No agreement.",
  start: "The player begins at close range without touch.",
  continue: "Continue only the established action without touch or escalation.",
  stop: "End the exchange about this activity immediately. Release any position. No new offer.",
  finish: "The action has ended. The player sits back.",
  wait: "Hold the current phase. Do not supply any missing answer or movement.",
  idle: "",
} satisfies Record<Receipt["result"], string>;

/** Only the selected act, its observable status and expressive guidance reach the narrator. */
export function activityDirection(r: Receipt): string | undefined {
  if (r.result === "idle") return undefined;
  const history = r[r.focus];
  const topic = r.line === "disclose" ? "sharing an interest"
    : r.focus === "sniff" ? "player smelling your bare feet without contact" : "you giving a footjob (discussion only)";
  const direction = r.focus === "footjob" && r.result === "accept"
    ? "Agree only to discuss it. No commitment to perform it or movement."
    : resultDirection[r.result];
  return [
    `Activity decision — ${topic}. ${direction}`,
    `Phase: ${history.phase}. Do not change this outcome, infer permission or add touch.`,
    history.condition && `Unmet: ${history.condition}.`,
    history.completions > 0 && (r.result === "offer" || r.result === "accept") && "Use the ease of a familiar exchange without assuming an answer.",
    r.cue && `Expression: ${r.cue}.`,
    r.lead && `Direction if taken up: ${r.lead}.`,
    r.scent ? `Only the player perceives this foot scent: ${r.scent.replaceAll("_", " ")}.` : "No scent claim.",
  ].filter(Boolean).join(" ");
}

/** Present observable actions only. Every submission is resolved again under the exchange lock. */
export function activityView(receipt?: Receipt): ChatActivityView {
  if (!receipt) return { status: "ready", focus: "sniff", choices: ["disclose", "pause", "ask", "footjob"] };
  const { focus, result, seated } = receipt;
  const h = receipt[focus];
  if (h.phase === "underway") return { status: "underway", focus, choices: ["finish", "stop"] };
  if (h.phase === "agreed") {
    return focus === "sniff" ? { status: "agreed", focus, choices: ["start", "stop"] }
      : { status: "discussion", focus, choices: ["stop"] };
  }
  if (h.phase === "pending") {
    if (h.condition) {
      const renew = focus === "sniff" ? "ask" : "footjob";
      return { status: "conditional", focus, condition: h.condition, choices: ["pause", renew, "stop"] };
    }
    return { status: "offered", focus, choices: ["yes", "stop"] };
  }
  const choices: ActivityLine[] = [];
  if (!receipt.disclosure) choices.push("disclose");
  choices.push("pause");
  // A participant can reopen their own refusal. Do not prompt them to repeat a refused request.
  if (!receipt.sniff.recipient.refused) choices.push("ask");
  if (!receipt.footjob.actor.refused) choices.push("footjob");
  const status = result === "stop" ? "stopped"
    : result === "decline" ? "declined"
    : result === "finish" ? "completed"
    : receipt.line === "disclose" && receipt.disclosure ? "shared"
    : result !== "idle" ? "unanswered"
    : seated ? "seated" : receipt.disclosure ? "shared" : "ready";
  return { status, focus, choices };
}
