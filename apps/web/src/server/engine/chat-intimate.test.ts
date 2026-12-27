import { describe, expect, it } from "vitest";
import { activityLine, activityLines, chatActivityReceiptSchema, type ChatActivityReceipt } from "@/contracts/turns/chat-intimate";
import { activityDirection, activityView, prepareActivity, type ActivityTurn } from "./chat-intimate";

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
    const distressed = step(started, undefined, { facts: { ...turn.facts, mood: "distressed" } });
    expect(distressed.sniff.recipient.experience).toBe("negative");
    expect(distressed.sniff.actor.experience).toBeUndefined();
    expect(JSON.stringify(activityView(distressed))).not.toContain("negative");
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
    const hard = step(seat, "ask", { profile: { interest: "foot-fetish", boundary: true } });
    expect(activityView(hard).choices).not.toContain("ask");
    expect(step(hard, "ask").result).toBe("decline");
    const refused = step(seat, "ask", { profile: { interest: "foot-fetish", disposition: "repulsed" } });
    expect(refused.sniff.recipient.refused).toBe(true);
    expect(step(refused, "pause").result).toBe("idle");
    expect(step(refused, "ask").result).toBe("decline");
    const stopped = step(step(seat, "pause"), "stop");
    expect(step(stopped, "pause").result).toBe("idle");
    expect(step(step(stopped, "pause"), "ask").sniff.phase).toBe("agreed");
  });

  it("does not teach an unavailable listener, or disclose the reason to the player", () => {
    const busy = { facts: { ...turn.facts, occupied: true } };
    const unheard = step(undefined, "disclose", busy);
    expect(unheard.sniff.recipient.knowsInterest).toBe(false);
    expect(unheard.disclosure).toBeUndefined();
    expect(step(unheard, "ask", busy).sniff.phase).toBe("idle");
    expect(step(unheard, "pause").result).toBe("idle");
    expect(activityView(unheard)).toEqual({
      focus: "sniff", status: "unanswered", choices: ["disclose", "pause", "ask", "footjob"],
    });
  });

  it("offers only the specific next transitions for a condition and a discussion", () => {
    const waiting = step(undefined, "ask");
    expect(activityView(waiting)).toEqual({
      status: "conditional", focus: "sniff", condition: "privacy", choices: ["pause", "ask", "stop"],
    });
    const seated = step(undefined, "pause");
    const covered = step(seated, "ask", { facts: { ...turn.facts, feetBare: false } });
    expect(covered.sniff.condition).toBe("position");
    const changed = step(covered);
    expect(changed.sniff.phase).toBe("pending");
    expect(step(changed, "ask").sniff.phase).toBe("agreed");
    const talk = step(seated, "footjob");
    expect(activityDirection(talk)).toContain("Agree only to discuss");
    expect(activityView(talk)).toEqual({ status: "discussion", focus: "footjob", choices: ["stop"] });
  });
});
