import { expect, it } from "vitest";
import { readActivityEvidence } from "@/contracts/turns/chat-activity-evidence";
import { activityLines, chatActivityReceiptSchema, type ChatActivityReceipt } from "@/contracts/turns/chat-intimate";
import { projectActivityContext, type ActivityContext } from "./chat-activity-context";
import { naturalActivityDirection, ownsActivityReply, prepareNaturalActivity, verifyActivitySpeech } from "./chat-activity-turn";

const invitation = 'She smiles.\n\n“Would you like to come close and smell my bare feet without touching them?”';
const grant = 'She nods.\n\n“Yes, you can come close and smell my bare feet without touching them.”';
const facts = { occupied: false, feetBare: true, tired: false, aroused: false, traits: { confidence: 75 } };

function conversation() {
  let previous: ChatActivityReceipt | undefined;
  let context: ActivityContext = {};
  let reply = "";
  let sequence = 0;
  return (content: string, prose = "She smiles.", covered = false) => {
    const guard = String(++sequence);
    const evidence = readActivityEvidence({
      speaker: "p", listener: "n", source: { id: guard, version: guard }, content,
    });
    const current = { ...facts, feetBare: !covered };
    const scene = projectActivityContext(context, evidence, {
      presence: "present", changedPlace: false, withinPlaceMove: false, reset: false, facts: current,
    });
    const prepared = prepareNaturalActivity({
      partner: "p", npc: "n", guard, previous, evidence, content, scene, present: true, reset: false,
      profile: { interest: "foot-fetish", overrides: [
        { action: "action.sniff_feet", role: "recipient", disposition: "enjoying" },
        { action: "action.footjob", role: "actor", disposition: "enjoying" },
      ] },
      facts: current,
      offer: previous && {
        reply, revision: previous.sniff.revision, guard: previous.guard,
        sameScene: true, currentTake: true, immediate: true,
      },
    });
    context = scene.context;
    reply = prose;
    previous = chatActivityReceiptSchema.parse(verifyActivitySpeech(prepared, reply));
    return previous;
  };
}

it("keeps staging out of directed settlement and lets a later pause support an answerable offer", () => {
  const send = conversation();
  send("I like feet.");
  expect(ownsActivityReply(send("I sit beside you on the couch."))).toBe(false);
  expect(ownsActivityReply(send("We're alone."))).toBe(false);
  const offer = send("The credits roll.", invitation);
  expect(offer.result).toBe("offer");
  expect(naturalActivityDirection(offer)).toContain("Leave the answer");
  expect(send("Sure, I'd like that.", "“All right.”").sniff.phase).toBe("agreed");
  expect(send("I lean in to smell your feet.").sniff.phase).toBe("underway");
  expect(send("I stay quiet.").result).toBe("continue");
  expect(send("I finish and sit back.").sniff).toMatchObject({ phase: "completed", completions: 1 });
  expect(send(activityLines.ask).sniff.condition).toBe("position");
});

it("requires a fresh request after a condition and honors a withdrawal over assent", () => {
  const send = conversation();
  const ask = "Could I smell your feet?";
  expect(send(ask).sniff.condition).toBe("privacy");
  send(activityLines.pause);
  expect(send("I wait.").sniff.phase).toBe("pending");
  expect(send(ask, grant).sniff.phase).toBe("agreed");
  expect(send("I lean in to smell your feet.").sniff.phase).toBe("underway");
  expect(send("Yes. Please stop!").sniff).toMatchObject({ phase: "interrupted", completions: 0 });
});

it.each(["She looks away.", "“Would you like more popcorn?”", "“No, please don’t.”"])(
  "withholds permission when the prepared offer or acceptance is missing from %s", (reply) => {
    const send = conversation();
    send("I like feet.");
    expect(send(activityLines.pause, reply).result).toBe("ask");
    expect(send("Sure.").sniff.phase).not.toBe("agreed");
    send(activityLines.pause);
    expect(send("Can I smell your feet?", reply).result).toBe("ask");
    expect(send(activityLines.start).sniff.phase).not.toBe("underway");
  },
);

it("keeps a discussion separate and rechecks coverage even after agreement", () => {
  const talk = conversation();
  talk(activityLines.pause);
  expect(talk("Can we talk about a footjob?", "“Yes, we can talk about a footjob.”").footjob.phase).toBe("agreed");
  expect(talk(activityLines.start).sniff.phase).toBe("idle");
  const send = conversation();
  send(activityLines.pause);
  send("May I smell your feet?", grant);
  expect(send(activityLines.start, "She nods.", true).sniff.phase).toBe("withdrawn");
});

it("lets the player change the subject without a permanent refusal or a stale answer", () => {
  const send = conversation();
  send("I like feet.");
  send(activityLines.pause, invitation);
  const later = send("How about another film?", "“How about a comedy?”");
  expect(ownsActivityReply(later)).toBe(false);
  expect(later.sniff.actor.refused).toBe(false);
  expect(send("Yes.").sniff.phase).not.toBe("agreed");
});

it("does not carry an agreement to another recipient or another activity", () => {
  const send = conversation();
  send(activityLines.pause);
  send(activityLines.ask, grant);
  expect(send("I lean near your feet to smell his feet.").result).toBe("wait");
  expect(send("I lean in to smell his feet.").result).toBe("wait");
  const changed = send("Can we discuss a footjob?", "“Yes, we can talk about a footjob.”");
  expect(changed.sniff.phase).toBe("withdrawn");
  expect(changed.footjob.phase).toBe("agreed");
});

it.each(["I sit back. I finish.", "I sit back and I finish."])("does not complete after moving back in %s", line => {
  const send = conversation();
  send(activityLines.pause);
  send(activityLines.ask, grant);
  send(activityLines.start);
  expect(send(line).sniff).toMatchObject({ phase: "interrupted", completions: 0 });
});
