import { describe, expect, it } from "vitest";
import {
  intimateActivities,
  intimateProfileSchema,
  resolveIntimatePreference,
  type IntimateAction,
  type IntimateProfile,
} from "./intimate";

const bareProfile = { interest: "foot-fetish" } as const;
const sniff = "action.sniff_feet";

describe("intimate preference contracts", () => {
  it("accepts the registry's actions and roles as authored override scopes", () => {
    for (const action of Object.keys(intimateActivities) as IntimateAction[]) {
      const activity = intimateActivities[action];
      const overrides = Object.keys(activity.roles).map((role) => ({ action, role }));
      const profile = { interest: activity.interest, overrides };
      expect(intimateProfileSchema.parse(profile)).toEqual(profile);
    }
  });

  it("preserves an absent profile and resolves a bare interest to curiosity only", () => {
    const profile = intimateProfileSchema.parse(bareProfile);
    expect(profile).toEqual(bareProfile);
    expect(resolveIntimatePreference(undefined, sniff, "actor")).toBeUndefined();
    const preference = resolveIntimatePreference(profile, sniff, "actor");
    expect(preference).toEqual({ interest: bareProfile.interest, disposition: "curious" });
    expect(preference).not.toHaveProperty("consent");
  });

  it("merges each field by role, action, then general preference", () => {
    const profile = intimateProfileSchema.parse({
      ...bareProfile,
      acceptance: "accepting",
      disposition: "indifferent",
      motivation: "partner",
      initiation: "cue",
      overrides: [
        { action: sniff, role: "recipient", disposition: "enthusiastic", initiation: undefined },
        { action: sniff, disposition: "enjoying", lead: "follow", scent: "natural", initiation: "wait" },
      ],
    });
    expect(resolveIntimatePreference(profile, sniff, "recipient")).toMatchObject({
      acceptance: "accepting",
      disposition: "enthusiastic",
      motivation: "partner",
      initiation: "wait",
      lead: "follow",
      scent: "natural",
    });
    expect(resolveIntimatePreference(profile, sniff, "actor")?.disposition).toBe("enjoying");
    expect(resolveIntimatePreference(profile, "action.kiss_feet", "recipient")).toEqual({
      interest: bareProfile.interest,
      acceptance: "accepting",
      disposition: "indifferent",
      motivation: "partner",
      initiation: "cue",
    });
  });

  it("rejects unknown activities, roles, and permission fields", () => {
    const invalidProfiles = [
      { ...bareProfile, consent: true },
      { ...bareProfile, overrides: [{ action: "action.other" }] },
      { ...bareProfile, overrides: [{ action: sniff, role: "other" }] },
      { ...bareProfile, overrides: [{ action: sniff, consent: true }] },
    ];
    for (const invalidProfile of invalidProfiles) {
      expect(intimateProfileSchema.safeParse(invalidProfile).success).toBe(false);
    }
  });

  it.each([
    { action: sniff },
    { action: sniff, role: "actor" },
  ])("rejects a duplicate override scope $action $role", (rule) => {
    const result = intimateProfileSchema.safeParse({ ...bareProfile, overrides: [rule, rule] });
    expect(result.error?.issues).toContainEqual(expect.objectContaining({ path: ["overrides", 1] }));
  });

  it.each(["boundary", "privateOnly"] as const)("allows %s to tighten only", (restriction) => {
    const profile = intimateProfileSchema.parse({
      ...bareProfile,
      [restriction]: false,
      overrides: [{ action: sniff, [restriction]: true }],
    });
    expect(resolveIntimatePreference(profile, sniff, "actor")?.[restriction]).toBe(true);
    expect(resolveIntimatePreference(profile, "action.kiss_feet", "actor")?.[restriction]).toBe(false);

    const relaxAction: IntimateProfile = {
      ...bareProfile,
      overrides: [
        { action: sniff, role: "recipient", [restriction]: false },
        { action: sniff, [restriction]: true },
      ],
    };
    const relaxGeneral: IntimateProfile = {
      ...bareProfile,
      [restriction]: true,
      overrides: [{ action: sniff, [restriction]: false }],
    };
    for (const invalidProfile of [relaxAction, relaxGeneral]) {
      const result = intimateProfileSchema.safeParse(invalidProfile);
      expect(result.error?.issues).toContainEqual(expect.objectContaining({ path: ["overrides", 0, restriction] }));
      expect(resolveIntimatePreference(invalidProfile, sniff, "recipient")?.[restriction]).toBe(true);
    }
  });
});
