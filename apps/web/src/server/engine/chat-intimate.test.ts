import { describe, expect, it } from "vitest";
import { activityLine, activityLines, chatActivityReceiptSchema, type ChatActivityReceipt } from "@/contracts/turns/chat-intimate";
import { activityDirection, prepareActivity, type ActivityTurn } from "./chat-intimate";

const turn: ActivityTurn = {
  npc: "npc", partner: "player", guard: "line", present: true, reset: false, withdrawal: false,
  profile: {
    interest: "foot-fetish", overrides: [
      { action: "action.sniff_feet", role: "recipient", disposition: "enjoying", lead: "follow" },
      { action: "action.footjob", role: "actor", disposition: "enthusiastic" },
    ],
  },
  facts: { traits: { confidence: 50 }, tired: false, aroused: false, occupied: false, feetBare: true, scent: "warm_skin" },
};

function step(previous: ChatActivityReceipt | undefined, line?: ActivityTurn["line"], patch?: Partial<ActivityTurn>) {
  const r = prepareActivity({ ...turn, previous, line, withdrawal: line === "stop", ...patch });
  return chatActivityReceiptSchema.parse(JSON.parse(JSON.stringify(r)));
}

describe("Character Chat admission and filtered direction", () => {
  it("takes only whole player lines as answers, never a question about one", () => {
    expect(activityLine(activityLines.yes)).toBe("yes");
    expect(activityLine(`What if I said ${activityLines.yes}`)).toBeUndefined();
    expect(activityLine("Yes")).toBeUndefined();
    expect(step(undefined, "yes").sniff.phase).toBe("idle");
    expect(step(undefined, "start").sniff.phase).toBe("idle");
  });

  it("volunteers only after disclosure, with a real opening, then leaves the answer and start to the player", () => {
    const disclosed = step(undefined, "disclose");
    expect(step(disclosed).result).toBe("idle");
    expect(step(disclosed, "pause", { present: false }).sniff.phase).toBe("idle");
    const offer = step(disclosed, "pause");
    expect(offer.result).toBe("offer");
    expect(activityDirection(offer)).toContain("follow");
    expect(activityDirection(offer)).not.toMatch(/warm skin|enjoying|footjob|confidence|npc|playerProfile/);
    expect(step(offer, "pause").sniff).toEqual(offer.sniff);
    expect(step(offer, "start").sniff.phase).toBe("pending");
    const agreement = step(offer, "yes");
    expect(agreement.scent).toBeUndefined();
    const started = step(agreement, "start");
    expect(activityDirection(started)).toContain("warm skin");
    expect(step(started, "footjob").result).toBe("continue");
    expect(step(started, "footjob").footjob.phase).toBe("idle");
    expect(step(started, "finish").sniff.completions).toBe(1);
    expect(step(started, "stop").sniff.completions).toBe(0);
    expect(step(started, undefined, { reset: true }).sniff.phase).toBe("interrupted");
  });

  it("honors conditions, rechecks present willingness and never infers physical scope", () => {
    const conditional = step(undefined, "ask");
    expect(conditional.sniff.condition).toBe("privacy");
    const seated = step(conditional, "pause");
    expect(step(seated, "start").sniff.phase).toBe("pending");
    const agreed = step(seated, "ask");
    expect(agreed.sniff.phase).toBe("agreed");
    for (const patch of [
      { facts: { ...turn.facts, occupied: true } }, { facts: { ...turn.facts, feetBare: false } },
      { facts: { ...turn.facts, tired: true } }, { facts: { ...turn.facts, mood: "distressed" as const } },
      { partnerProfile: { interest: "foot-fetish" as const, boundary: true } },
    ]) {
      expect(step(agreed, "start", patch).sniff.phase).toBe("withdrawn");
    }
    const onlyTalk = step(step(undefined, "pause"), "footjob");
    expect(onlyTalk.footjob.phase).toBe("agreed");
    expect(step(onlyTalk, "start").footjob.phase).toBe("agreed");
    expect(step(onlyTalk, "start").sniff.phase).toBe("idle");
  });

  it("keeps prior refusals binding without promoting repetition to enthusiasm", () => {
    const seat = step(step(undefined, "disclose"), "pause", { facts: { ...turn.facts, traits: {} } });
    const refused = step(seat, "ask", { profile: { interest: "foot-fetish", disposition: "repulsed" } });
    expect(refused.sniff.recipient.refused).toBe(true);
    expect(step(refused, "pause").result).toBe("idle");
    expect(step(refused, "ask").result).toBe("decline");
    const stopped = step(step(seat, "pause"), "stop");
    expect(step(stopped, "pause").result).toBe("idle");
    expect(step(step(stopped, "pause"), "ask").sniff.phase).toBe("agreed");
  });
});
