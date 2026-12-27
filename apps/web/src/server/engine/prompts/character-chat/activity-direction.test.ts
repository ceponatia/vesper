import { describe, expect, it } from "vitest";
import { narratorPromptUnits, type NarratorInstructionSource } from "@/contracts/narrator-prompts";
import { attr, maraProfile } from "@/server/test-support";
import { buildCharacterChatPromptNodes, buildCharacterChatPromptParts } from "./single";
import type { CharacterChatPromptInput } from "./types";

const activityDirection = "Activity decision: answer the invitation and leave the next move to the player.";

function invitation(): CharacterChatPromptInput {
  return {
    name: "Mara",
    profile: maraProfile({
      attributes: [attr("feet.smell", "cheesy"), attr("presentation.scent_baseline", "cedar")],
      intimacy: "Character private note",
      preferences: [
        { target: "compliment", valence: "like", intensity: 6, hint: "appreciates praise for her work" },
        { target: "foot_contact", valence: "like", intensity: 6, hint: "Foot contact preference" },
        { target: "proposition", valence: "like", intensity: 6, hint: "Intimate proposition preference" },
      ],
      traits: [
        { id: "social.guardedness", value: 60, source: "creation" },
        { id: "intimate.inhibition", value: 60, source: "creation" },
      ],
    }),
    player: { name: "Robin", exposed: true, intimacy: "Player private note" },
    state: { meters: { intoxication: 0.9 }, regard: 0, conditions: [] },
    sensoryAllowance: "focused_description",
    sensoryFocus: { sense: "smell", target: "foot", region: "foot", intimate: false },
  };
}

describe("solo chat activity direction", () => {
  it("renders once in the binding turn digest in production and with a Prompt Lab override", () => {
    const override: NarratorInstructionSource = {
      kind: "test",
      templateId: "test-template",
      templateName: "Test template",
      revisionId: "test-revision",
      revision: 1,
      body: "Write in the character's established voice.",
      bodyHash: "test-hash",
      templateLanguage: "plain_v0",
    };
    const base = { ...invitation(), activityDirection };
    const digest = narratorPromptUnits(buildCharacterChatPromptNodes(base).tail)
      .find(({ text }) => text.includes(activityDirection));
    expect(digest?.authority).toBe("runtime_invariant");

    const production = buildCharacterChatPromptParts(base);
    const promptLab = buildCharacterChatPromptParts({ ...base, instructionSource: override });
    expect(promptLab.prefix).toContain(override.body);
    for (const { prefix, tail } of [production, promptLab]) {
      expect(prefix).not.toContain(activityDirection);
      expect(tail).toMatch(/Right now \(directives for THIS turn only/);
      expect(tail.split(activityDirection)).toHaveLength(2);
    }
  });

  it("withholds competing guidance and focused detail while preserving ordinary preference and sensory context", () => {
    const base = invitation();
    const legacy = buildCharacterChatPromptParts(base);
    expect(buildCharacterChatPromptParts({ ...base, activityDirection: " \n " })).toEqual(legacy);

    const { prefix, tail } = buildCharacterChatPromptParts({ ...base, activityDirection });
    expect(prefix).toContain("appreciates praise for her work");
    expect(prefix).toContain("cedar");
    for (const guidance of [
      "Foot contact preference", "Intimate proposition preference", "Character private note", "Player private note",
      "When the moment turns intimate", "When a scene turns intimate", "Escalation:", "loosening you",
    ]) {
      expect(`${legacy.prefix}\n${legacy.tail}`).toContain(guidance);
      expect(`${prefix}\n${tail}`).not.toContain(guidance);
    }
    expect(legacy.tail).not.toContain("foot scent");
    expect(tail).not.toContain("Sensory focus candidate");
    expect(tail).not.toContain("Sensory allowance this turn");

    const unrelatedFocus = buildCharacterChatPromptParts({
      ...base,
      sensoryFocus: { sense: "smell", target: "hair", region: "hair", intimate: false },
    });
    expect(unrelatedFocus.tail).toContain("Sensory focus candidate");
    expect(unrelatedFocus.tail).toContain("Mara's hair");
  });

  it("keeps foot scent out of standing attributes, phrasing hints, and transient condition overrides", () => {
    const { profile } = invitation();
    const { prefix, tail } = buildCharacterChatPromptParts({
      name: "Mara",
      profile,
      sensoryAllowance: "close_range_hook",
      state: {
        meters: {}, regard: 0,
        conditions: [{
          id: "work", label: "On her feet all day", startedAtMinutes: 0,
          attributeEffects: [
            { attributeId: "feet.smell", value: "pungent" },
            { attributeId: "presentation.scent_baseline", value: "soap" },
          ],
        }],
      },
    });
    expect(prefix).toContain("Lands well: foot contact");
    expect(tail).toContain("scent: soap");
    expect(prefix).not.toMatch(/foot scent|dense fermented funk/i);
    expect(tail).not.toMatch(/foot scent|pungent/i);
  });

  it("does not render activity direction for an authored minor", () => {
    const base = invitation();
    const { prefix, tail } = buildCharacterChatPromptParts({
      ...base,
      profile: { ...base.profile, age: "16" },
      activityDirection,
    });
    expect(prefix).toContain("This character is a minor");
    expect(tail).not.toContain(activityDirection);
    expect(tail).not.toContain("Player private note");
    expect(tail).not.toContain("Sensory focus candidate");
  });
});
