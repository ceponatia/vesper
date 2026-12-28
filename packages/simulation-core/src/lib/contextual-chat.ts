import { z } from "zod";
import {
  contextActions, contextActionSchema, contextConditionSchema, contextSourceSchema,
  type ContextAction, type ContextObservation,
} from "../contracts/contextual-chat";
import { simulationHash } from "./hash";

const actor = contextSourceSchema.shape.id;
const actionSet = z.array(contextActionSchema).max(contextActions.length)
  .refine(items => new Set(items).size === items.length);
const sceneSchema = z.strictObject({
  present: z.boolean(),
  permitted: z.boolean(),
  occupied: z.boolean(),
  // One shared, within-reach object per activity. Absence means no proof of access.
  access: actionSet,
});
export type ContextualScene = z.infer<typeof sceneSchema>;

const commitmentSchema = z.strictObject({
  id: actor, action: contextActionSchema, speaker: actor, recipient: actor,
  phase: z.enum(["offered", "conditional", "accepted", "started", "completed", "cancelled", "interrupted", "expired"]),
  conditions: z.array(contextConditionSchema).max(1),
  proposed: contextSourceSchema,
  accepted: contextSourceSchema.optional(),
  satisfied: contextSourceSchema.optional(),
  started: contextSourceSchema.optional(),
  completed: contextSourceSchema.optional(),
});
type Commitment = z.infer<typeof commitmentSchema>;

function open(c?: Commitment) {
  return c?.phase === "offered" || c?.phase === "conditional" || c?.phase === "accepted" || c?.phase === "started";
}

/** A bounded projection carried by the host's revisioned reply proof. Keep
 * provenance, never private profile scores or observation text. */
export const contextualStateSchema = z.strictObject({
  revision: z.number().int().positive(),
  player: actor, npc: actor, source: contextSourceSchema, scene: sceneSchema,
  commitment: commitmentSchema.optional(),
  physical: z.array(z.strictObject({
    object: contextActionSchema, holder: actor, source: contextSourceSchema,
  })).max(contextActions.length),
  knowledge: z.array(z.strictObject({
    knower: actor, subject: actor, action: contextActionSchema, positive: z.boolean(),
    kind: z.enum(["disclosure", "correction", "feedback"]), source: contextSourceSchema,
  })).max(contextActions.length),
  // A pending or past invitation suppresses another unsolicited approach.
  invited: actionSet,
  choice: z.enum(["wait", "continue", "respond", "offer", "act"]),
  opportunity: z.string().min(1).max(256).optional(),
  available: z.boolean(),
}).refine(state => {
  const { player, npc, commitment: c, physical, knowledge } = state;
  if (player === npc || physical.some(p => p.holder !== player && p.holder !== npc) ||
      knowledge.some(k => k.knower !== npc || k.subject !== player) ||
      new Set(physical.map(p => p.object)).size !== physical.length ||
      new Set(knowledge.map(k => k.action)).size !== knowledge.length) return false;
  if (state.choice === "offer" && (c?.phase !== "offered" || c.proposed.id !== state.source.id)) return false;
  if (state.choice === "act" && !physical.some(p => p.holder === npc && p.source.id === state.source.id)) return false;
  if (!c) return true;
  if (c.speaker !== npc || c.recipient !== player || c.id !== `offer:${c.proposed.id}` ||
      !state.invited.includes(c.action) || !!c.completed !== (c.phase === "completed") ||
      (c.satisfied && (!c.accepted || !c.conditions.length))) return false;
  if (open(c) && (!state.available || !state.scene.permitted || !state.scene.present ||
      state.scene.occupied || !state.scene.access.includes(c.action))) return false;
  if (c.phase === "offered") return !c.accepted && !c.started && !c.conditions.length && state.choice === "offer";
  if (c.phase === "conditional") return !!c.accepted && !!c.conditions.length && !c.satisfied && !c.started;
  if (c.phase === "cancelled" || c.phase === "expired") return !c.started;
  return !!c.accepted && (!c.conditions.length || !!c.satisfied) &&
    (c.phase === "accepted" ? !c.started : !!c.started);
});
export type ContextualState = z.infer<typeof contextualStateSchema>;

/** Values come from the identified character, never the reader. */
export interface ContextualMotive {
  interests: readonly ContextAction[];
  tired: boolean;
  mood?: "warm" | "distressed" | "neutral";
  regard?: number;
  initiative?: number;
  goal?: ContextAction;
}

export interface ContextualTurn {
  previous?: ContextualState;
  player: string;
  npc: string;
  source: ContextualState["source"];
  observations: readonly ContextObservation[];
  scene: ContextualScene;
  motive: ContextualMotive;
  competingQuestion?: boolean;
  reset?: boolean;
  degraded?: boolean;
}

/** The host may commit only this negative transition before streaming. A
 * failed reply must never roll back a stop or re-open an expired question. */
export function closeContextualTurn(state: ContextualState, withdrawn: boolean): ContextualState {
  const c = state.commitment;
  if (!c || !open(c)) return state;
  return {
    ...state, revision: state.revision + 1, choice: "wait",
    commitment: { ...c, phase: c.started ? "interrupted" : withdrawn ? "cancelled" : "expired" },
  };
}

function owned(o: ContextObservation, state: ContextualState) {
  if (o.actor !== state.player) return false;
  if (o.channel === "speech") return o.speaker === state.player && o.recipient === state.npc;
  return o.channel === "action" && (!o.speaker || o.speaker === state.player);
}

function stops(o: ContextObservation, c: Commitment) {
  if (o.mode !== "current" || (o.action && o.action !== c.action) || (o.referent && o.referent !== c.id)) return false;
  return o.kind === "withdrawal" || (c.phase === "offered" && o.kind === "response" &&
    o.channel === "speech" && o.positive === false && o.referent === c.id);
}

function advance(c: Commitment, o: ContextObservation, source: ContextualTurn["source"]): Commitment | undefined {
  if (o.referent !== c.id || o.action !== c.action || o.positive === false ||
      (o.object && o.object !== c.action)) return;
  if (c.phase === "offered" && o.kind === "response" && o.channel === "speech" && o.positive === true &&
      (o.mode === "current" || (o.mode === "conditional" && o.condition))) {
    return {
      ...c, phase: o.condition ? "conditional" : "accepted",
      conditions: o.condition ? [o.condition] : [], accepted: source,
    };
  }
  if (o.mode !== "current") return;
  if (c.phase === "conditional" && o.kind === "condition" && o.condition === c.conditions[0]) {
    return { ...c, phase: "accepted", satisfied: source };
  }
  if (o.channel !== "action" || o.condition) return;
  if (c.phase === "accepted" && o.kind === "start") return { ...c, phase: "started", started: source };
  if (c.phase === "started" && o.kind === "completion") return { ...c, phase: "completed", completed: source };
}

/** Called against a private copy. Player actions never assign the NPC a
 * physical fact. Only explicit speech can revise that NPC's knowledge. */
function recordObservation(state: ContextualState, o: ContextObservation, previous?: ContextualState) {
  const { player, npc, source, commitment: c, scene } = state;
  const { action, kind } = o;
  if (!action || o.mode !== "current" || o.condition) return;
  if (kind === "self" && o.channel === "action" && o.object === action && o.positive !== false &&
      scene.access.includes(action) && !scene.occupied && !state.physical.some(p => p.object === action) &&
      (!open(c) || c?.action === action)) {
    state.physical.push({ object: action, holder: player, source });
  }
  if (o.channel !== "speech" || (kind !== "disclosure" && kind !== "feedback" && kind !== "correction")) return;
  if (kind === "feedback" && (!c || c.phase !== "completed" || c.id !== o.referent || c.action !== action ||
      c.completed?.id !== previous?.source.id)) return;
  if (kind === "correction" && !state.knowledge.some(k => k.action === action)) return;
  if (kind !== "correction" && o.positive === undefined) return;
  const positive = o.positive === true;
  if (state.knowledge.some(k => k.action === action && k.positive === positive && k.kind === kind)) return;
  state.knowledge = state.knowledge.filter(k => k.action !== action);
  state.knowledge.push({ knower: npc, subject: player, action, kind, positive, source });
}

function offer(state: ContextualState, action: ContextAction) {
  state.choice = "offer";
  if (!state.invited.includes(action)) state.invited.push(action);
  state.commitment = {
    id: `offer:${state.source.id}`, speaker: state.npc, recipient: state.player, action,
    phase: "offered", conditions: [], proposed: state.source,
  };
}

interface Candidate {
  kind: "act" | "offer";
  action: ContextAction;
  score: number;
}

/** A request is a chance to respond, not an agreement. Otherwise only
 * fresh shared evidence or a change in availability can displace waiting. */
function choose(state: ContextualState, input: ContextualTurn, request?: ContextAction) {
  const { motive, previous } = input;
  const { scene, knowledge, physical } = state;
  const options: Candidate[] = [];
  for (const action of contextActions) {
    if (!scene.access.includes(action) || !motive.interests.includes(action)) continue;
    const known = knowledge.find(k => k.action === action);
    if (request) {
      // A fresh request may reopen a subject. The listener remembers
      // explicit past feedback, not an inferred reaction to completion.
      const experience = known?.kind === "feedback" ? (known.positive ? 10 : -20) : 0;
      if (request === action) options.push({ kind: "offer", action, score: 100 + experience });
      continue;
    }
    const goal = motive.goal === action;
    if (known?.positive && !state.invited.includes(action)) {
      options.push({ kind: "offer", action, score: 25 + (goal ? 15 : 0) });
    } else if (goal && !known && !state.invited.includes(action) && !physical.some(p => p.object === action)) {
      options.push({ kind: "act", action, score: 20 });
    }
  }
  // A repeat send, identical disclosure or a new message ID alone is not
  // a new opportunity. Even waiting consumes this particular opening.
  const basis = knowledge.map(k => [k.action, k.source.id, k.source.version]);
  const opportunity = request ? `request:${state.source.id}` : simulationHash([
    basis, motive.goal, [...scene.access].sort(), state.available,
  ]);
  if (!request && ((!knowledge.length && !motive.goal) ||
      (previous?.opportunity === opportunity && previous.available === state.available))) return;
  state.opportunity = opportunity;
  if (!state.available) return;
  // Keep a stable registry tie-breaker. Waiting wins a tie, or when the
  // character is too reticent to interrupt on their own.
  const drive = (motive.initiative ?? 0) + (motive.mood === "warm" ? 10 : 0) +
    Math.max(-20, Math.min(20, (motive.regard ?? 0) / 5));
  let best: Candidate | undefined;
  for (const option of options) {
    if (option.score + drive > 60 && (!best || option.score > best.score)) best = option;
  }
  if (best?.kind === "offer") offer(state, best.action);
  if (best?.kind === "act") {
    state.choice = "act";
    state.physical.push({ object: best.action, holder: state.npc, source: state.source });
  }
}

/** Resolve only admitted, source-validated committed sends. The Chat host
 * verifies visible current-take proof and the revision again at write time.
 * Retakes reuse that proof and never call this resolver. */
export function resolveContextualTurn(input: ContextualTurn): ContextualState {
  const { player, npc, previous, source, scene, motive } = input;
  if (player === npc || (previous && (previous.player !== player || previous.npc !== npc))) {
    throw new Error("Contextual participant mismatch");
  }
  if (previous?.source.id === source.id) return previous;
  const state: ContextualState = {
    player, npc, source, scene, revision: (previous?.revision ?? 0) + 1,
    commitment: previous?.commitment,
    physical: [...(previous?.physical ?? [])],
    knowledge: [...(previous?.knowledge ?? [])],
    invited: [...(previous?.invited ?? [])],
    choice: scene.occupied ? "continue" : "wait",
    opportunity: previous?.opportunity,
    available: scene.present && scene.permitted && !scene.occupied && !motive.tired && motive.mood !== "distressed",
  };
  const c = state.commitment;
  const observations = input.observations.filter(o => owned(o, state));
  const moved = input.reset || observations.some(o => o.mode === "current" && o.kind === "scene");
  if (moved) state.physical = [];
  const prohibited = moved || !scene.present || !scene.permitted;
  const unresolved = input.degraded || input.observations.some(o => o.kind === "ambiguous" || o.kind === "unsupported");
  const pivot = observations.some(o => o.mode === "current" && o.kind === "topic");
  if (c && open(c) && observations.some(o => stops(o, c))) {
    state.commitment = { ...c, phase: c.started ? "interrupted" : "cancelled" };
    state.choice = "respond";
    return state;
  }
  if (!prohibited && !unresolved) {
    for (const observation of observations) recordObservation(state, observation, previous);
  }
  if (c && open(c)) {
    if (prohibited || !state.available || !scene.access.includes(c.action) || !motive.interests.includes(c.action)) {
      state.commitment = { ...c, phase: c.started ? "interrupted" : "expired" };
      return state;
    }
    // Require a distinct committed turn for each consequential transition.
    const steps = observations.filter(o => ["response", "condition", "start", "completion"].includes(o.kind));
    const step = steps.length === 1 && steps[0];
    const next = !unresolved && !pivot && !input.competingQuestion && step && advance(c, step, source);
    if (next) {
      state.commitment = next;
      state.choice = "respond";
    } else if (c.phase === "offered") {
      state.commitment = { ...c, phase: "expired" };
    } else {
      state.choice = "continue";
    }
    return state;
  }
  if (prohibited || unresolved || pivot || input.competingQuestion) return state;
  if (!input.observations.length) choose(state, input);
  else if (observations.length === 1) {
    const o = observations[0];
    if (o?.channel === "speech" && (o.kind === "offer" || o.kind === "request") && o.action &&
        o.mode === "current" && o.positive !== false && !o.condition && !o.referent) {
      choose(state, input, o.action);
    }
  }
  return state;
}
