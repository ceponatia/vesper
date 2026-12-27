import { advanceIntimateHistory } from "@vesper/simulation-core/intimate-history";
import { describe, expect, it } from "vitest";
import { readActivityEvidence } from "@/contracts/turns/chat-activity-evidence";
import { activityLines, initialActivity, type ChatActivityReceipt } from "@/contracts/turns/chat-intimate";
import { activityAnswer, type VisibleOffer } from "./chat-activity-answer";

function proposal(focus: ChatActivityReceipt["focus"] = "sniff", by = "npc") {
  const receipt = initialActivity("player", "npc", "opening-exchange");
  const history = receipt[focus];
  receipt[focus] = advanceIntimateHistory(history, {
    ...history.scope, revision: history.revision, by, adults: true, boundary: false, kind: "propose",
  });
  receipt.focus = focus;
  receipt.result = "offer";
  return receipt;
}

const previous = proposal();
const offer: VisibleOffer = {
  reply: "She smiles.\n\n“Would you like to come close and smell my bare feet without touching them?”",
  revision: previous.sniff.revision, guard: previous.guard, sameScene: true, currentTake: true, immediate: true,
};

function answer(content: string, overrides: Partial<Parameters<typeof activityAnswer>[0]> = {}) {
  const evidence = readActivityEvidence({
    source: { id: "player-turn", version: "content-version" }, speaker: "player", listener: "npc", content,
  });
  return activityAnswer({ previous, offer, evidence, content, ...overrides });
}

describe("binding an answer to the visible activity offer", () => {
  it.each(["Yes, please.", "“Sure,” I reply.", "Yes, I’d like that. No touching.", activityLines.yes])(
    "accepts an attributable answer %s", (content) => expect(answer(content)).toBe("yes"),
  );

  it.each(["No, thank you.", "I’d rather just watch the film."])(
    "binds an unambiguous refusal %s", (content) => expect(answer(content)).toBe("decline"),
  );

  it.each([
    "Yes, only if we take a break first.", "Yes, but can we finish the movie first?", "Sure?",
    "Yes. What are we watching?", "Yes. I lean close to smell your bare feet.",
    "No. Actually, yes.", "No, I’m talking about the film.", "Not yet.", "Yes. ((This is just practice.))",
  ])("leaves a competing or qualified answer unsettled for %s", (content) => {
    expect(answer(content)).toBe("clarify");
  });

  it.each([
    "I smile.", "I reach for my phone.", "I don't want popcorn.", "She said, “Yes.”",
    "“No,” Mara replies.", "*Yes.*", "((No.))", "“Yes.",
  ])("leaves an unrelated or unattributable beat outside the offer for %s", (content) => {
    expect(answer(content)).toBeUndefined();
  });

  it.each([
    undefined, { ...offer, sameScene: false }, { ...offer, currentTake: false }, { ...offer, immediate: false },
    { ...offer, guard: "other-exchange" }, { ...offer, revision: offer.revision + 1 },
    { ...offer, reply: "She smiles.\n\n“Would you like some popcorn?”" },
  ])("leaves a missing or invalid predecessor unresolved with %j", (candidate) => {
    expect(answer(activityLines.yes, { offer: candidate })).toBe("clarify");
    expect(answer("No, thank you.", { offer: candidate })).toBe("clarify");
  });

  it("binds the exact action and ordered participant roles", () => {
    const discussion = proposal("footjob");
    expect(answer("Sure.", { previous: discussion })).toBe("clarify");
    const wrongPair = readActivityEvidence({
      source: { id: "player-turn", version: "content-version" }, speaker: "someone-else", listener: "npc", content: "Sure.",
    });
    expect(answer("Sure.", { evidence: wrongPair })).toBe("clarify");
  });

  it("requires a pending NPC proposal without a condition", () => {
    const playerProposal = proposal("sniff", "player");
    const history = previous.sniff;
    const conditional = advanceIntimateHistory(history, {
      ...history.scope, revision: history.revision, by: "player", adults: true, boundary: false,
      kind: "condition", condition: "privacy",
    });
    expect(answer("Yes.", { previous: playerProposal })).toBe("clarify");
    expect(answer("Yes.", { previous: { ...previous, result: "wait" } })).toBe("clarify");
    expect(answer("Yes.", {
      previous: { ...previous, sniff: conditional }, offer: { ...offer, revision: conditional.revision },
    })).toBe("clarify");
    expect(answer("Yes.", { previous: initialActivity("player", "npc", "opening-exchange") })).toBeUndefined();
  });
});
