import { describe, expect, it } from "vitest";
import { circadianCurveV1, METER_FIXED_POINT_ONE } from "@vesper/simulation-core/contracts/bodies";
import { exposedRegions, intimateRegionsBare, type WornItemInput } from "@/contracts/items/visibility";
import { familiarityBandMidpoint, regardBandMidpoint } from "@/contracts/relationships/bands";
import { CHAT_INTIMATE_AROUSAL_AT } from "@/contracts/turns/chat-intimacy";
import { attr, makeProfile } from "@/server/test-support";
import { chatIntimateFacts } from "./chat-intimate-facts";
import { seedChatScenario, seedChatState } from "./chat-state/seed";
import type { ResolvedChatWardrobe } from "./chat-wardrobe";

function resolvedWardrobe(worn: readonly WornItemInput[]): ResolvedChatWardrobe {
  const exposure = exposedRegions(worn);
  return {
    garments: "",
    exposure,
    exposed: intimateRegionsBare(exposure),
    hairOcclusion: "none",
    wornItemIds: worn.map((item) => item.garmentId),
    overlay: "",
    partVisibility: {},
    worn,
  };
}

function fixture(profile = makeProfile()) {
  return {
    profile,
    state: seedChatState(profile),
    scenario: { ...seedChatScenario(profile), clockMinutes: 180 },
    wardrobe: resolvedWardrobe([]),
  };
}

describe("chatIntimateFacts", () => {
  it("projects registered trait ids and gives valid saved overlays their normal precedence", () => {
    const input = fixture(makeProfile({
      traits: [
        { id: "temperament.confidence", value: -50, source: "creation" },
        { id: "social.dominance", value: 55, source: "manual" },
        { id: "intimate.libido", value: 47, source: "creation" },
        { id: "social.directness", value: 999, source: "manual" },
        { id: "social.empathy", value: 30, source: "creation" },
      ],
    }));
    input.state.traitOverlays = [
      { id: "temperament.confidence", value: 42, source: "narrative" },
      { id: "social.dominance", value: -15, source: "narrative" },
    ];
    expect(chatIntimateFacts(input).traits).toEqual({ confidence: 42, dominance: 55, libido: 47 });
  });

  it("requires familiarity and regard for closeness, while hostility follows regard alone", () => {
    const input = fixture();
    input.state.regard = regardBandMidpoint("cherished");
    expect(chatIntimateFacts(input).relationship).toBeUndefined();
    input.state.familiarity = familiarityBandMidpoint("familiar");
    expect(chatIntimateFacts(input).relationship).toBe("close");
    input.state.regard = regardBandMidpoint("hostile");
    expect(chatIntimateFacts(input).relationship).toBe("hostile");
  });

  it("uses circadian fatigue, arousal and distress independently", () => {
    const input = fixture();
    input.state.meters.energy = circadianCurveV1.bedtimeFixedPoint / METER_FIXED_POINT_ONE;
    input.state.meters.arousal = CHAT_INTIMATE_AROUSAL_AT;
    expect(chatIntimateFacts(input)).toMatchObject({ tired: false, mood: "relaxed", aroused: true });
    input.scenario.clockMinutes = 20 * 60; // Next day at 04:00, with the same reserve.
    expect(chatIntimateFacts(input)).toMatchObject({ tired: true, aroused: true, occupied: false });
    expect(chatIntimateFacts(input).mood).toBeUndefined();
    input.state.meters.stress = 0.9;
    expect(chatIntimateFacts(input).mood).toBe("distressed");
  });

  it("reads ongoing incapacity from the body and ignores premature or expired conditions", () => {
    const input = fixture();
    input.state.conditions = [{
      id: "collapse",
      label: " Asleep ",
      startedAtMinutes: 181,
      durationMinutes: 5,
      attributeEffects: [],
    }];
    expect(chatIntimateFacts(input).occupied).toBe(false);
    input.scenario.clockMinutes = 181;
    expect(chatIntimateFacts(input).occupied).toBe(true);
    input.scenario.clockMinutes = 186;
    expect(chatIntimateFacts(input).occupied).toBe(false);
    input.state.meters.intoxication = 0.9;
    expect(chatIntimateFacts(input).occupied).toBe(true);
  });

  it("withholds scent through partial footwear and in unreliable or unreadable wardrobes", () => {
    const input = fixture(makeProfile({ attributes: [attr("feet.smell", "warm_skin", "manual")] }));
    expect(chatIntimateFacts(input)).toMatchObject({ feetBare: true, scent: "warm_skin" });
    const partial = resolvedWardrobe([{
      instanceId: "sandal",
      garmentId: "sandal",
      name: "sandal",
      layer: 2,
      opacity: "sheer",
      coverage: ["heel"],
    }]);
    const unreadable = { ...input.wardrobe };
    delete unreadable.worn;
    for (const wardrobe of [partial, unreadable, { ...input.wardrobe, unreliable: true }]) {
      const facts = chatIntimateFacts({ ...input, wardrobe });
      expect(facts.feetBare).toBe(false);
      expect(facts).not.toHaveProperty("scent");
    }
  });

  it.each([
    attr("feet.smell", "warm_skin", "narrative"),
    attr("feet.smell", "unknown_scent", "manual"),
    attr("feet.smell", "faint_ozone", "manual"),
  ])("does not attest ineligible profile scent $source/$value or an overlay", (attribute) => {
    const input = fixture(makeProfile({ attributes: [attribute] }));
    input.state.attributeOverlays = [attr("feet.smell", "warm_skin", "narrative")];
    expect(chatIntimateFacts(input)).not.toHaveProperty("scent");
  });
});
