import { describe, expect, it } from "vitest";
import { emptyIntimateHistory, intimateHistorySchema, type IntimateHistory } from "../contracts/intimate-history";
import {
  advanceIntimateHistory,
  intimateObservation,
  intimatePerspective,
  type IntimateAccess,
} from "./intimate-history";

const scope = { actor: "mara", recipient: "june", action: "action.sniff_feet" } as const;
const { actor, recipient } = scope;
const outsider = "sam";
const access: IntimateAccess = {
  supported: true,
  withinReach: true,
  feetBare: true,
  conflict: false,
  scent: "musky",
};

function event(history: IntimateHistory, by: string) {
  return { ...history.scope, by, revision: history.revision, adults: true, boundary: false, access };
}

function propose(history = emptyIntimateHistory(scope)) {
  return advanceIntimateHistory(history, { ...event(history, actor), kind: "propose" });
}

function agree(history = propose()) {
  return advanceIntimateHistory(history, { ...event(history, recipient), kind: "agree" });
}

function begin(history = agree()) {
  return advanceIntimateHistory(history, { ...event(history, actor), kind: "begin" });
}

describe("intimate activity history", () => {
  it("requires a fresh answer after a condition and exposes scent only to the actor after onset", () => {
    const pending = propose();
    expect(pending.phase).toBe("pending");
    const staleAnswer = { ...event(pending, recipient), kind: "agree" } as const;
    expect(advanceIntimateHistory(pending, { ...event(pending, actor), kind: "agree" })).toBe(pending);
    expect(begin(pending)).toBe(pending);

    const conditioned = advanceIntimateHistory(pending, {
      ...event(pending, recipient), kind: "condition", condition: "position",
    });
    expect(conditioned).toMatchObject({ phase: "pending", condition: "position" });
    expect(agree(conditioned)).toBe(conditioned);
    expect(begin(conditioned)).toBe(conditioned);

    const renewed = propose(conditioned);
    expect(renewed.phase).toBe("pending");
    expect(renewed.condition).toBeUndefined();
    expect(begin(renewed)).toBe(renewed);
    expect(advanceIntimateHistory(renewed, staleAnswer)).toBe(renewed);
    const agreed = agree(renewed);
    expect(agreed.phase).toBe("agreed");
    expect(intimateObservation(agreed, actor, access)).toBeUndefined();

    const underway = begin(agreed);
    expect(underway.phase).toBe("underway");
    expect(intimateObservation(underway, actor, access)).toStrictEqual({ scent: "musky" });
    expect(intimateObservation(underway, recipient, access)).toBeUndefined();
    expect(intimateObservation(underway, outsider, access)).toBeUndefined();
  });

  it("applies an event once and rejects proposals while awaiting a response", () => {
    const history = emptyIntimateHistory(scope);
    const proposal = { ...event(history, actor), kind: "propose" } as const;
    const pending = advanceIntimateHistory(history, proposal);
    expect(pending.revision).toBe(history.revision + 1);
    expect(advanceIntimateHistory(pending, proposal)).toBe(pending);
    expect(propose(pending)).toBe(pending);
  });

  it("blocks the original proposer from reopening a declined request", () => {
    const pending = propose();
    const declined = advanceIntimateHistory(pending, { ...event(pending, recipient), kind: "decline", boundary: true });
    expect(declined.phase).toBe("declined");
    expect(intimatePerspective(declined, actor)?.refused).toBe(true);
    expect(propose(declined)).toBe(declined);
    expect(intimatePerspective(declined, recipient)?.refused).toBe(true);
    const reopened = advanceIntimateHistory(declined, { ...event(declined, recipient), kind: "propose" });
    expect(reopened.phase).toBe("pending");
    expect(intimatePerspective(reopened, actor)?.refused).toBe(false);
  });

  it("records a direct refusal without opening a forbidden proposal", () => {
    const idle = emptyIntimateHistory(scope);
    const blocked = advanceIntimateHistory(idle, { ...event(idle, recipient), kind: "decline", boundary: true });
    expect(blocked.phase).toBe("declined");
    expect(propose(blocked)).toBe(blocked);
    expect(advanceIntimateHistory(blocked, { ...event(blocked, recipient), kind: "decline", boundary: true })).toBe(blocked);
  });

  it("withdraws an agreement before onset", () => {
    const agreed = agree();
    const withdrawn = advanceIntimateHistory(agreed, { ...event(agreed, recipient), kind: "withdraw" });
    expect(withdrawn).toMatchObject({ phase: "withdrawn", completions: 0 });
    expect(intimatePerspective(agreed, recipient)?.pending).toBe(true);
    expect(begin(withdrawn)).toBe(withdrawn);
  });

  it("interrupts an ongoing activity when a participant withdraws or support is lost", () => {
    const underway = begin();
    const withdrawn = advanceIntimateHistory(underway, { ...event(underway, recipient), kind: "withdraw" });
    const unsupported = advanceIntimateHistory(underway, {
      ...event(underway, actor), kind: "recheck", access: { ...access, supported: false },
    });

    for (const interrupted of [withdrawn, unsupported]) {
      expect(interrupted).toMatchObject({ phase: "interrupted", completions: 0 });
      expect(intimateObservation(interrupted, actor, access)).toBeUndefined();
      expect(advanceIntimateHistory(interrupted, { ...event(interrupted, actor), kind: "complete" })).toBe(interrupted);
    }

    const reflected = advanceIntimateHistory(withdrawn, {
      ...event(withdrawn, recipient), kind: "reflect", experience: "negative",
    });
    expect(intimatePerspective(reflected, recipient)).toMatchObject({ experience: "negative", familiar: false });
    expect(intimatePerspective(reflected, actor)?.experience).toBeUndefined();
    expect(advanceIntimateHistory(reflected, {
      ...event(reflected, recipient), kind: "reflect", experience: "positive",
    })).toBe(reflected);
  });

  it("rechecks physical evidence before resuming and never resumes automatically", () => {
    const h = begin();
    expect(advanceIntimateHistory(h, { ...event(h, actor), kind: "begin", access: undefined })).toBe(h);
    expect(advanceIntimateHistory(h, { ...event(h, actor), kind: "recheck" })).toBe(h);
    const lost = advanceIntimateHistory(h, { ...event(h, actor), kind: "recheck", access: undefined });
    expect(lost.phase).toBe("interrupted");
    expect(begin(lost)).toBe(lost);
    const fresh = agree(propose(lost));
    const missing = { ...event(fresh, actor), kind: "begin" } as const;
    Reflect.deleteProperty(missing, "boundary");
    expect(advanceIntimateHistory(fresh, missing).phase).toBe("withdrawn");
    expect(advanceIntimateHistory(fresh, { ...event(fresh, actor), kind: "begin", boundary: true }).phase).toBe("withdrawn");
    expect(begin(fresh).phase).toBe("underway");
    expect(intimateHistorySchema.safeParse({ ...lost, sharedCue: true }).success).toBe(false);
    expect(intimateHistorySchema.safeParse({ ...lost, phase: "completed" }).success).toBe(false);
  });

  it("records completion separately from either participant's private experience", () => {
    const underway = begin();
    const earlyReflection = { ...event(underway, recipient), kind: "reflect", experience: "positive" } as const;
    expect(advanceIntimateHistory(underway, earlyReflection)).toBe(underway);
    const complete = { ...event(underway, actor), kind: "complete" } as const;
    const completed = advanceIntimateHistory(underway, complete);
    expect(completed).toMatchObject({ phase: "completed", completions: 1 });
    expect(advanceIntimateHistory(completed, complete)).toBe(completed);
    expect(intimateObservation(completed, actor, access)).toBeUndefined();
    expect(intimatePerspective(completed, recipient)).toMatchObject({ familiar: true, experience: undefined });

    const reflected = advanceIntimateHistory(completed, { ...earlyReflection, revision: completed.revision });
    expect(intimatePerspective(reflected, recipient)).toMatchObject({ familiar: true, experience: "positive" });
    expect(intimatePerspective(reflected, actor)).toStrictEqual(intimatePerspective(completed, actor));
    expect(intimateHistorySchema.safeParse(reflected).success).toBe(true);
  });

  it("keeps disclosure scoped to the listener and rejects invalid event scope", () => {
    const history = emptyIntimateHistory(scope);
    const disclosure = { ...event(history, actor), kind: "disclose", boundary: true } as const;
    expect(advanceIntimateHistory(history, { ...disclosure, by: outsider })).toBe(history);
    expect(advanceIntimateHistory(history, { ...disclosure, actor: recipient, recipient: actor })).toBe(history);
    expect(advanceIntimateHistory(history, { ...disclosure, action: "action.kiss_feet" })).toBe(history);

    const disclosed = advanceIntimateHistory(history, disclosure);
    expect(disclosed.phase).toBe("idle");
    expect(intimatePerspective(disclosed, actor)).toStrictEqual(intimatePerspective(history, actor));
    expect(intimatePerspective(disclosed, recipient)?.knownInterest).toBe(true);
    expect(intimatePerspective(disclosed, outsider)).toBeUndefined();
  });

  it("does not treat an authored preference as an agreement or physical evidence", () => {
    const pending = propose();
    const preference = { disposition: "enthusiastic", scent: "strong" };
    const premature = { ...event(pending, actor), kind: "begin", preference } as const;
    expect(advanceIntimateHistory(pending, premature)).toBe(pending);

    const agreed = agree(pending);
    const unsupported = { ...premature, revision: agreed.revision, access: undefined };
    expect(advanceIntimateHistory(agreed, unsupported)).toBe(agreed);
    expect(intimateHistorySchema.safeParse({ ...agreed, actor: { ...agreed.actor, preference } }).success).toBe(false);
  });
});
