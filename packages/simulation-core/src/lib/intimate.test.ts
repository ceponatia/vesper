import { describe, expect, it } from "vitest";
import { resolveIntimateChoice, type IntimateMoment } from "./intimate";

const mara: IntimateMoment = {
  profile: { interest: "foot-fetish", disposition: "enjoying" },
  action: "action.footjob",
  role: "actor",
  npcAdult: true,
  partnerAdult: true,
  traits: { confidence: 85, guardedness: -80, directness: 80, playfulness: 85 },
  trigger: "pause",
  privacy: true,
  feasible: true,
  knownInterest: true,
  experience: "positive",
};

const june: IntimateMoment = {
  ...mara,
  profile: { interest: "foot-fetish", disposition: "enjoying", lead: "follow" },
  traits: { confidence: -80, guardedness: 80, directness: -75, playfulness: 85 },
};

describe("resolveIntimateChoice", () => {
  it("lets Mara volunteer at a massage pause while June continues the massage", () => {
    expect(resolveIntimateChoice(mara)).toMatchObject({ decision: "initiate", cue: "playful" });
    expect(resolveIntimateChoice(june)).toMatchObject({ decision: "continue" });
  });

  it("lets June accept a direct request and prefer to follow", () => {
    expect(resolveIntimateChoice({ ...june, trigger: "request", knownInterest: false })).toMatchObject({
      decision: "accept",
      cue: "teasing",
      lead: "follow",
    });
  });

  it("lets June invite with a familiar shared cue while preferring to follow", () => {
    const cue: IntimateMoment = { ...june, trigger: "cue", familiar: true, experience: "positive" };
    expect(resolveIntimateChoice(cue)).toMatchObject({ decision: "continue" });
    expect(resolveIntimateChoice({ ...cue, sharedCue: true })).toMatchObject({
      decision: "invite",
      lead: "follow",
    });
  });

  it("lets a character wait to initiate and still prefer to lead after a request", () => {
    const waiting: IntimateMoment = {
      ...mara,
      profile: { interest: "foot-fetish", disposition: "enjoying", initiation: "wait", lead: "lead" },
    };
    expect(resolveIntimateChoice(waiting)).toMatchObject({ decision: "continue" });
    expect(resolveIntimateChoice({ ...waiting, trigger: "request" })).toMatchObject({
      decision: "accept",
      lead: "lead",
    });
  });

  it("lets a repulsed character decline a direct request despite eagerness and agreeableness", () => {
    expect(
      resolveIntimateChoice({
        ...mara,
        profile: { interest: "foot-fetish", disposition: "repulsed" },
        traits: { ...mara.traits, agreeableness: 95 },
        trigger: "request",
        wish: "yes",
        aroused: true,
      }),
    ).toMatchObject({ decision: "decline" });
  });

  it("can welcome a disclosure and still decline to participate", () => {
    const disclosed: IntimateMoment = {
      ...mara,
      profile: { interest: "foot-fetish", disposition: "repulsed", acceptance: "accepting", boundary: true },
      trigger: "disclosure",
    };
    expect(resolveIntimateChoice(disclosed)).toStrictEqual({ decision: "continue", cue: "warm" });
    expect(resolveIntimateChoice({ ...disclosed, trigger: "request" })).toMatchObject({ decision: "decline" });
  });

  it.each([
    { reason: "the partner's interest is private", overrides: { knownInterest: false } },
    { reason: "an earlier offer is pending", overrides: { pending: true } },
    { reason: "an earlier offer was refused", overrides: { refused: true } },
  ])("keeps the current activity when $reason", ({ overrides }) => {
    expect(resolveIntimateChoice({ ...mara, ...overrides })).toMatchObject({ decision: "continue" });
  });

  it.each([
    { reason: "a moment boundary", overrides: { boundary: true } },
    {
      reason: "an authored boundary",
      overrides: { profile: { interest: "foot-fetish", disposition: "enjoying", boundary: true } },
    },
  ] satisfies { reason: string; overrides: Partial<IntimateMoment> }[])(
    "declines a direct request across $reason",
    ({ overrides }) => {
      expect(resolveIntimateChoice({ ...mara, ...overrides, trigger: "request" })).toMatchObject({
        decision: "decline",
      });
    },
  );

  it.each([
    { condition: "rest", overrides: { tired: true } },
    { condition: "privacy", overrides: { privacy: false } },
    { condition: "position", overrides: { feasible: false } },
  ])("conditions a request on $condition and keeps the current activity at a pause", ({ condition, overrides }) => {
    expect(resolveIntimateChoice({ ...mara, ...overrides, trigger: "request" })).toMatchObject({
      decision: "conditional",
      condition,
    });
    expect(resolveIntimateChoice({ ...mara, ...overrides })).toMatchObject({ decision: "continue" });
  });

  it.each([
    { change: "withdrawal", overrides: { withdrawn: true } },
    { change: "loss of feasibility", overrides: { feasible: false } },
    { change: "fatigue", overrides: { tired: true } },
  ])("stops the ongoing action after $change", ({ overrides }) => {
    expect(resolveIntimateChoice({ ...mara, ...overrides, trigger: "change", ongoing: true })).toMatchObject({
      decision: "stop",
    });
  });

  it.each([{ npcAdult: false }, { partnerAdult: false }])(
    "omits the choice when either participant lacks adult eligibility (%j)",
    (overrides) => {
      expect(resolveIntimateChoice({ ...mara, ...overrides, trigger: "request" })).toBeUndefined();
    },
  );

  it("exposes only presentation fields even when private profile and dyad evidence inform the choice", () => {
    expect(
      resolveIntimateChoice({ ...june, trigger: "request", familiar: true, experience: "positive" }),
    ).toStrictEqual({ decision: "accept", cue: expect.any(String), lead: "follow" });
  });
});

describe("choice under changed circumstances", () => {
  const request: IntimateMoment = { ...mara, trigger: "request" };

  it("needs a narrower reason before accepting an unfamiliar variation", () => {
    const unfamiliar = { ...request, experience: undefined };
    expect(resolveIntimateChoice(unfamiliar)?.decision).toBe("ask");
    expect(resolveIntimateChoice({
      ...unfamiliar,
      profile: { interest: "foot-fetish", overrides: [
        { action: mara.action, role: mara.role, disposition: "enthusiastic" },
      ] },
    })?.decision).toBe("accept");
  });

  it("distinguishes indifference, curiosity, reluctance, and doing a favor", () => {
    const decide = (disposition: NonNullable<IntimateMoment["profile"]>["disposition"], warmth = 0) =>
      resolveIntimateChoice({ ...request, traits: { warmth }, profile: { interest: "foot-fetish", disposition } })?.decision;
    expect(decide("indifferent")).toBe("redirect");
    expect(decide("indifferent", 80)).toBe("alternative");
    expect(decide("curious")).toBe("ask");
    expect(decide("uncomfortable")).toBe("decline");
    expect(decide("accommodating")).toBe("accept");
    expect(resolveIntimateChoice({ ...request, experience: "negative" })?.decision).toBe("hesitate");
    expect(resolveIntimateChoice({ ...request, experience: "negative", tired: true })?.decision).toBe("hesitate");
    expect(resolveIntimateChoice({ ...request, privacy: false, profile: { interest: "foot-fetish" } })?.decision).toBe("ask");
  });

  it("keeps demands, discomfort and energy separate from personality", () => {
    const pause = { ...mara, traits: { libido: 80 }, attraction: true, familiar: true };
    expect(resolveIntimateChoice(pause)?.decision).toBe("continue");
    expect(resolveIntimateChoice({ ...pause, aroused: true })?.decision).toBe("initiate");
    expect(resolveIntimateChoice({ ...pause, aroused: true, occupied: true })?.decision).toBe("continue");
    expect(resolveIntimateChoice({ ...request, mood: "distressed" })?.decision).toBe("decline");
    expect(resolveIntimateChoice({ ...pause, ongoing: true, trigger: "change" })?.decision).toBe("adjust");
  });
});
