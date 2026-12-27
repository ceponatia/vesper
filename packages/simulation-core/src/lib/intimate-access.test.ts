import { describe, expect, it } from "vitest";
import { intimateActivities, type IntimateAction, type IntimateProfile } from "../contracts/intimate";
import { canStartIntimateAction, observeIntimateAction, type IntimateAccess } from "./intimate-access";

const sniff = "action.sniff_feet";
const closeWithoutContact: IntimateAccess = {
  supported: true,
  withinReach: true,
  feetBare: true,
  conflict: false,
};
const attestedScent = "faint soap";

describe("intimate physical access", () => {
  it("admits the close-range action without touch or a known scent", () => {
    expect(canStartIntimateAction(sniff, closeWithoutContact)).toBe(true);
    expect(observeIntimateAction(sniff, closeWithoutContact)).toBeUndefined();
  });

  it.each([
    { supported: false },
    { withinReach: false },
    { feetBare: false },
    { conflict: true },
  ])("blocks both start and scent when a physical prerequisite fails (%j)", (failure) => {
    const access = { ...closeWithoutContact, ...failure, scent: attestedScent };
    expect(canStartIntimateAction(sniff, access)).toBe(false);
    expect(observeIntimateAction(sniff, access)).toBeUndefined();
  });

  it("blocks both start and scent when any required physical fact is unknown", () => {
    expect(canStartIntimateAction(sniff)).toBe(false);
    expect(observeIntimateAction(sniff)).toBeUndefined();

    for (const missing of Object.keys(closeWithoutContact) as (keyof IntimateAccess)[]) {
      const access = { ...closeWithoutContact, [missing]: undefined, scent: attestedScent };
      expect(canStartIntimateAction(sniff, access)).toBe(false);
      expect(observeIntimateAction(sniff, access)).toBeUndefined();
    }
  });

  it("blocks other registered actions, including contact variants", () => {
    const access = { ...closeWithoutContact, scent: attestedScent };
    const otherActions = (Object.keys(intimateActivities) as IntimateAction[]).filter((action) => action !== sniff);
    for (const action of otherActions) {
      expect(canStartIntimateAction(action, access)).toBe(false);
      expect(observeIntimateAction(action, access)).toBeUndefined();
    }
  });

  it("returns the attested scent regardless of preference and never invents a source", () => {
    const preference: IntimateProfile = { interest: "foot-fetish", scent: "strong" };
    const access = { ...closeWithoutContact, preference };

    expect(observeIntimateAction(sniff, access)).toBeUndefined();
    expect(observeIntimateAction(sniff, { ...access, scent: " " })).toBeUndefined();
    expect(observeIntimateAction(sniff, { ...access, scent: attestedScent })).toStrictEqual({
      scent: attestedScent,
    });
  });
});
