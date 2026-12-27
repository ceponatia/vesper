import { describe, expect, it } from "vitest";
import { initialActivity, type ChatActivityReceipt } from "@/contracts/turns/chat-intimate";
import { activitySpeechInstruction, visibleActivityReply } from "./chat-activity-visible";

const initial = initialActivity("player", "npc", "exchange");
const offer: ChatActivityReceipt = { ...initial, result: "offer" };
const permission: ChatActivityReceipt = { ...initial, result: "accept", line: "ask" };
const discussion: ChatActivityReceipt = { ...initial, result: "accept", focus: "footjob", line: "footjob" };
const acknowledged: ChatActivityReceipt = { ...initial, result: "accept", line: "yes" };
const invitation = '“Would you like to come close and smell my bare feet without touching them?”';
const grant = '"Yes, you may sniff my bare feet up close, no touching."';
const speak = (reply: string, receipt: ChatActivityReceipt = offer) => visibleActivityReply(receipt, reply, "Mara Vale");

describe("visible Character Chat activity decisions", () => {
  it("recognizes differently phrased, complete offers and permissions spoken by the NPC", () => {
    expect(speak(`She smiles.\n\n${invitation}`)).toBe(true);
    expect(speak('[Mara] "Do you want to take a sniff of my bare feet up close — without contact?"')).toBe(true);
    expect(speak(`She nods.\n\n${grant}`, permission)).toBe(true);
    expect(speak('[Mara Vale] “Sure. You can lean closer to smell my bare feet without touching me.”', permission)).toBe(true);
  });

  it.each([
    ["a deictic question", '"Want to?"'],
    ["an unrelated question beside an offer", `${invitation}\n\n“Would you like a drink?”`],
    ["an unrelated second question in the same quote", '“Would you like to come close and sniff my bare feet without touching them? Where were we?”'],
    ["a missing contact limit", '"Want to come close and smell my bare feet?"'],
    ["an invitation with contact", '“Want to sniff and kiss my bare feet?”'],
    ["a reversed role", '“Would you like me to come close and smell your bare feet without touching them?”'],
    ["another speaker's words", `[Jo] ${invitation}`],
    ["a remembered quote", `She remembers that old invitation:\n\n${invitation}`],
    ["speech the player is made to say", `You say: ${invitation}`],
    ["private thought", `*She imagines saying, ${invitation}*`],
    ["remote speech introduced by prose", `The voice on the phone says:\n\n${invitation}`],
    ["an unfulfilled condition", '“Would you like to smell my bare feet without touching if you promise to be quick?”'],
    ["a later qualification", `${invitation}\n\n“Maybe later.”`],
    ["a broader permission", invitation + '\n\n“You can touch them.”'],
    ["a reversal", `${invitation}\n\n“Only if I say so again.”`],
    ["lost privacy", `${invitation}\n\nSomeone walks into the room.`],
    ["covered feet", `${invitation}\n\nShe pulls her socks back on.`],
    ["progressing the player into the action", `${invitation}\n\nYou lean in to smell her feet.`],
    ["an enactment of touch", `${invitation}\n\nYou brush her toes.`],
  ])("rejects %s", (_reason, reply) => expect(speak(reply)).toBe(false));

  it.each([
    "She glares, saying nothing.",
    "She seems to give you permission to smell her bare feet without touching them.",
    '“Yes. I did say you could smell my bare feet without touching them yesterday.”',
    '“I can let you smell my bare feet without touching when everyone leaves.”',
    '“You can smell my bare feet, and then touch them.”',
    '“You cannot smell my bare feet without touching them.”',
    '“Would you like to smell my bare feet without touching them?”',
    `${grant}\n\n“No, I changed my mind.”`,
    `${grant}\n\n“Maybe when the movie ends.”`,
  ])("rejects a missing, conditional or contradicted direct permission (%s)", reply => {
    expect(speak(reply, permission)).toBe(false);
  });

  it("keeps a discussion separate from permission to act", () => {
    expect(speak('“Yes, we can talk about a footjob.”', discussion)).toBe(true);
    expect(speak('“I’m open to discussing a footjob.”', discussion)).toBe(true);
    expect(speak('“Sure, I’ll give you a footjob.”', discussion)).toBe(false);
    expect(speak('“We can talk about a footjob.”\n\nShe starts giving you a footjob.', discussion)).toBe(false);
    expect(speak('“Would you like to talk about a footjob?”', { ...offer, focus: "footjob" })).toBe(false);
  });

  it("accepts a player's assent to a visible offer without demanding a second permission", () => {
    expect(speak('She smiles.\n\n“All right. No touching.”', acknowledged)).toBe(true);
    expect(speak('The TV flickers.', acknowledged)).toBe(false);
    expect(speak('She smiles and waits.', acknowledged)).toBe(true);
    expect(speak('“Actually, no. Not now.”', acknowledged)).toBe(false);
    expect(speak('“Maybe later.”', acknowledged)).toBe(false);
    expect(speak('“All right.”\n\nYou already smell her feet.', acknowledged)).toBe(false);
  });

  it("requests scoped character dialogue and leaves other narration outcomes alone", () => {
    expect(activitySpeechInstruction(offer)).toMatch(/one clear invitation.*quoted.*bare feet without touching.*wait/i);
    expect(activitySpeechInstruction(permission)).toMatch(/quoted.*bare feet without touching.*separate turn/i);
    expect(activitySpeechInstruction(discussion)).toMatch(/only to talk about a footjob/i);
    expect(activitySpeechInstruction(acknowledged)).toMatch(/acknowledge.*next move/i);
    expect(activitySpeechInstruction(initial)).toBeUndefined();
    expect(speak('“Shall we leave?”', initial)).toBe(true);
  });
});
