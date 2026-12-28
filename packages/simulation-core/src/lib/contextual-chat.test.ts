import { describe, expect, it } from "vitest";
import { contextActions, type ContextObservation } from "../contracts/contextual-chat";
import {
  closeContextualTurn, contextualStateSchema, resolveContextualTurn,
  type ContextualState, type ContextualTurn,
} from "./contextual-chat";

const player = "speaker";
const npc = "listener";
const scene = { present: true, permitted: true, occupied: false, access: [...contextActions] };
const motive = { interests: contextActions, tired: false, initiative: 50 };
type Label = Pick<ContextObservation, "kind"> & Partial<ContextObservation>;

function turn(previous?: ContextualState, labels: Label[] = [], overrides: Partial<ContextualTurn> = {}) {
  const state = resolveContextualTurn({
    previous, player, npc, scene, motive,
    source: { id: `m${(previous?.revision ?? 0) + 1}`, version: "v1" },
    observations: labels.map((label, i) => ({
      actor: player, speaker: player, recipient: npc, start: i, end: i + 1, text: "a",
      mode: "current", channel: "speech", action: "cards", ...label,
    })),
    ...overrides,
  });
  expect(contextualStateSchema.parse(state)).toEqual(state);
  return state;
}

const disclosure: Label = { kind: "disclosure", positive: true };
const request: Label = { kind: "request" };
const offered = () => turn(undefined, [request]);
const answer: Label = { kind: "response", positive: true, referent: "offer:m1" };
const start: Label = { kind: "start", channel: "action", referent: answer.referent };
const stop: Label = { kind: "withdrawal", referent: answer.referent };
const pickup: Label = { kind: "self", channel: "action", object: "cards" };

describe("a committed contextual exchange", () => {
  it("requires distinct attributable turns for acceptance, satisfaction, onset and completion", () => {
    const condition = "after-dinner";
    const pending = offered();
    const conditional = turn(pending, [{ ...answer, mode: "conditional", condition }]);
    expect(conditional.commitment).toMatchObject({ phase: "conditional", conditions: [condition] });
    for (const invalid of [start, { ...start, kind: "condition", condition: "tomorrow" } as const]) {
      expect(turn(conditional, [invalid]).commitment).toEqual(conditional.commitment);
    }
    const satisfied = turn(conditional, [{ ...start, kind: "condition", condition }]);
    expect(satisfied.commitment?.phase).toBe("accepted");
    const started = turn(satisfied, [start]);
    expect(started.commitment?.phase).toBe("started");
    const done = turn(started, [{ ...start, kind: "completion" }]);
    expect(done.commitment).toMatchObject({
      phase: "completed", proposed: pending.source, accepted: conditional.source,
      satisfied: satisfied.source, started: started.source, completed: done.source, conditions: [condition],
    });
    expect(done.knowledge).toEqual([]);
    const feedback: Label = { kind: "feedback", positive: true, referent: answer.referent };
    expect(turn(done, [{ ...feedback, actor: npc }]).knowledge).toEqual([]);
    expect(turn(turn(done, [{ kind: "topic" }]), [feedback]).knowledge).toEqual([]);
    const learned = turn(done, [feedback]);
    expect(learned.knowledge).toEqual([{
      knower: npc, subject: player, action: "cards", kind: "feedback", positive: true, source: learned.source,
    }]);
    const hesitant = { motive: { ...motive, initiative: -30 } };
    const disliked = turn(done, [{ ...feedback, positive: false }]);
    expect(turn(learned, [request], hesitant).choice).toBe("offer");
    expect(turn(disliked, [request], hesitant).choice).toBe("wait");
    expect(turn(learned, [{ kind: "topic" }]).commitment).toEqual(done.commitment);
  });

  it("lets a clear stop dominate competing evidence, even on the negative-only write path", () => {
    const accepted = turn(offered(), [answer]);
    const held = turn(accepted, [pickup]);
    const started = turn(held, [start]);
    for (const [before, phase] of [[held, "cancelled"], [started, "interrupted"]] as const) {
      const stopped = turn(before, [stop, start]);
      expect(stopped.commitment?.phase).toBe(phase);
      expect(stopped.physical).toEqual([{ object: "cards", holder: player, source: held.source }]);
      expect(turn(stopped, [start]).commitment).toEqual(stopped.commitment);
      const closed = closeContextualTurn(before, true);
      expect(closed.commitment).toEqual(stopped.commitment);
      expect(closeContextualTurn(closed, true)).toBe(closed);
      expect(contextualStateSchema.safeParse(closed).success).toBe(true);
    }
    expect(closeContextualTurn(offered(), false).commitment?.phase).toBe("expired");
    const interrupted = turn(started, [], { scene: { ...scene, occupied: true } });
    expect(interrupted.commitment?.phase).toBe("interrupted");
    expect(turn(interrupted).commitment).toEqual(interrupted.commitment);
    expect(closeContextualTurn(started, false).commitment).toEqual(interrupted.commitment);
  });

  it("consumes one answer window without inventing agreement or a refusal", () => {
    const pending = offered();
    for (const labels of [
      [], [{ kind: "topic" }], [answer, start], [answer, { kind: "ambiguous" }],
      [{ ...answer, mode: "conditional" }], [{ ...answer, referent: "stale" }],
      [{ ...answer, actor: npc }], [{ ...answer, action: "tea" }], [{ ...answer, recipient: player }],
    ] satisfies Label[][]) {
      const expired = turn(pending, labels);
      expect(expired.commitment?.phase).toBe("expired");
      expect(turn(expired, [answer]).commitment).toEqual(expired.commitment);
    }
    for (const overrides of [{ competingQuestion: true }, { reset: true }, { degraded: true }]) {
      expect(turn(pending, [answer], overrides).commitment?.phase).toBe("expired");
    }
  });

  it("checks the actor, channel, scene and physical access at the point of effect", () => {
    const accepted = turn(offered(), [answer]);
    for (const patch of [
      { actor: npc }, { channel: "speech" }, { channel: "thought" }, { channel: "ooc" },
      { channel: "quotation" }, { mode: "attempted" }, { mode: "historical" }, { mode: "hypothetical" },
    ] satisfies Partial<ContextObservation>[]) {
      expect(turn(undefined, [{ ...pickup, ...patch }]).physical).toEqual([]);
      expect(turn(accepted, [{ ...start, ...patch }]).commitment).toEqual(accepted.commitment);
    }
    for (const patch of [{ occupied: true }, { present: false }, { permitted: false }, { access: [] }]) {
      const overrides = { scene: { ...scene, ...patch } };
      expect(turn(undefined, [pickup], overrides).physical).toEqual([]);
      expect(turn(accepted, [start], overrides).commitment?.phase).toBe("expired");
    }
    expect(turn(undefined, [{ ...pickup, object: "help" }]).physical).toEqual([]);
    expect(contextualStateSchema.safeParse({ ...accepted, npc: player }).success).toBe(false);
    expect(contextualStateSchema.safeParse({ ...accepted, scene: { ...scene, access: [] } }).success).toBe(false);
    expect(contextualStateSchema.safeParse({
      ...accepted, commitment: { ...accepted.commitment, phase: "started" },
    }).success).toBe(false);
  });
});

describe("an NPC choosing whether to interrupt", () => {
  it("compares motivated alternatives with waiting, using shared knowledge only", () => {
    const known = turn(undefined, [disclosure]);
    expect(known.choice).toBe("wait");
    expect(turn(known)).toMatchObject({ choice: "offer", commitment: { action: "cards" } });
    for (const overrides of [
      { motive: { ...motive, interests: [] } }, { motive: { ...motive, tired: true } },
      { motive: { ...motive, initiative: 0 } }, { motive: { ...motive, mood: "distressed" } },
      { competingQuestion: true }, { scene: { ...scene, access: [] } },
    ] satisfies Partial<ContextualTurn>[]) {
      expect(turn(known, [], overrides).choice).toBe("wait");
    }
    const occupied = turn(known, [], { scene: { ...scene, occupied: true } });
    expect(occupied.choice).toBe("continue");
    expect(turn(occupied).choice).toBe("offer");
    const corrected = turn(known, [{ kind: "correction", positive: false }]);
    expect(turn(corrected).choice).toBe("wait");
    expect(turn(turn(undefined, [{ ...disclosure, channel: "thought" }])).knowledge).toEqual([]);
    const two = turn(known, [{ ...disclosure, action: "tea" }]);
    expect(turn(two, [], { motive: { ...motive, goal: "cards" } }).commitment?.action).toBe("cards");
  });

  it("consumes even a wait and requires the player to reopen a declined invitation", () => {
    const known = turn(undefined, [disclosure]);
    const waited = turn(known, [], { motive: { ...motive, initiative: 0 } });
    expect(waited.opportunity).toBeTruthy();
    expect(turn(waited).choice).toBe("wait");
    expect(turn(turn(waited, [disclosure])).opportunity).toBe(waited.opportunity);
    const proposal = turn(known);
    expect(resolveContextualTurn({
      previous: proposal, player, npc, scene, motive, source: proposal.source, observations: [],
    })).toBe(proposal);
    const declined = turn(proposal, [{ ...answer, referent: proposal.commitment?.id, positive: false }]);
    expect(declined.commitment?.phase).toBe("cancelled");
    const rested = turn(turn(declined, [], { motive: { ...motive, tired: true } }));
    expect(rested.choice).toBe("wait");
    expect(turn(rested, [request]).choice).toBe("offer");
  });

  it("may follow a feasible goal without moving an object held by someone else", () => {
    const overrides = { motive: { ...motive, goal: "cards" } } as const;
    const acted = turn(undefined, [], overrides);
    expect(acted.choice).toBe("act");
    expect(acted.physical).toEqual([{ object: "cards", holder: npc, source: acted.source }]);
    expect(turn(acted, [pickup]).physical).toEqual(acted.physical);
    const held = turn(undefined, [pickup]);
    expect(turn(held, [], overrides).choice).toBe("wait");
  });
});
