import { describe, expect, it } from "vitest";
import { readActivityEvidence, requestedActivity, vetoesAdvance, type ActivitySignal } from "./chat-activity-evidence";
import { activityLines } from "./chat-intimate";

function read(content: string) {
  return readActivityEvidence({ content, source: { id: "m", version: "v" }, speaker: "p", listener: "n" });
}

describe("attributed activity evidence", () => {
  it("keeps the proposer distinct from the physical actor", () => {
    expect(requestedActivity(read("Could I smell your feet?"))).toEqual({
      actor: "p", recipient: "n", action: "action.sniff_feet",
    });
    expect(requestedActivity(read("Can we discuss a footjob?"))).toEqual({
      actor: "n", recipient: "p", action: "action.footjob",
    });
    expect(requestedActivity(read("Yes"))).toBeUndefined();
  });

  it("preserves source coordinates across markup, Unicode and independent facts", () => {
    const content = '🍿 I smile. “I like feet.” *Nobody knows this.* We’re alone.';
    const evidence = read(content);
    expect(evidence.signals).toEqual(new Set(["disclose", "private"]));
    expect(evidence.observations.map(o => [o.channel, content.slice(o.start, o.end)])).toEqual([
      ["speech", "I like feet."], ["narration", "We’re alone."],
    ]);
    expect(JSON.stringify(evidence)).not.toContain("I like feet");
  });

  it.each([
    '*I like feet.*', '((Yes, I agree to that offer.))', '*to Mara: I like feet.*',
    'She said, “I like feet.”', '“Yes,” Mara replies.', 'I imagine saying “I like feet.”',
    '“I like feet,” I think to myself.', 'Earlier, he asked, "May I smell your feet?"',
    'I think, “Yes.”', 'Mara answers, “Yes.”', 'I say “Yes” to your question about the popcorn.',
    'She said, “I don’t like feet anymore.”', 'I think, “I’m not into feet.”',
    'I wrote, “You no longer have to ask me first.”', '*You no longer have to ask me first.*',
    '“I liked that last time,” I remember saying.', 'If I were joking, I might say “I liked that last time.”',
  ])("excludes non-player or private evidence from %s", (content) => {
    expect(read(content).signals.size).toBe(0);
  });

  it("refuses incomplete markup, oversized sentences and missing identities", () => {
    expect(read('"I like feet.').degraded).toBe("malformed");
    expect(read("x".repeat(700)).degraded).toBe("input_too_large");
    expect(read("I like feet.".repeat(1000)).degraded).toBe("input_too_large");
    expect(read("I like feet. ".repeat(65)).degraded).toBe("input_too_large");
    expect(readActivityEvidence({
      content: "Yes", speaker: "same", listener: "same", source: { id: "a", version: "v" },
    }).degraded).toBe("unknown_pair");
  });

  it("keeps all shortcuts as candidates and vetoes contradictory advances", () => {
    for (const [key, line] of Object.entries(activityLines)) {
      expect(read(line).signals.has(key === "footjob" ? "discuss" : key as ActivitySignal)).toBe(true);
    }
    const conflict = read('“Yes.” I want to stop now.');
    expect(conflict.signals.has("stop")).toBe(true);
    expect(conflict.signals.has("yes")).toBe(false);
    expect(read('“Yes. Not yet.”').signals.has("yes")).toBe(false);
    expect(read("“Yes.” I don’t agree.").signals.has("yes")).toBe(false);
    expect(read("I didn’t say “Yes.”").signals.has("yes")).toBe(false);
    expect(read("Yes. I’m not comfortable doing that.").signals.has("yes")).toBe(false);
    expect(read("I remember that offer, but I need you to stop.").signals.has("stop")).toBe(true);
    expect(read("I pick up the flowers. I smell them.").signals.has("start")).toBe(false);
  });

  it.each([
    ["I like feet, but actually, I’m not into feet.", "retractInterest"],
    ["I like feet. Actually, I don't.", "hold"],
    ["You no longer have to ask me first. Please ask me first.", "askFirst"],
    ["I liked that last time. I disliked that last time.", "dislike"],
    ["I liked that last time. Actually, I take it back.", "hold"],
  ] satisfies [string, ActivitySignal][])("keeps the restrictive interpretation of %s", (content, signal) => {
    expect(read(content).signals).toEqual(new Set([signal]));
  });

  it("attributes direct event feedback, including its reference to the last time", () => {
    const content = '“I liked that last time,” I say.';
    const { signals, observations } = read(content);
    expect(signals).toEqual(new Set(["praise"]));
    expect(observations.map(({ channel, start, end }) => [channel, content.slice(start, end)])).toEqual([
      ["speech", "I liked that last time,"],
    ]);
  });

  it.each([
    ["Could I smell your feet?", "ask"],
    ["Can we discuss a footjob?", "discuss"],
    ["Yes.", "yes"],
    ["I sniff your feet.", "start"],
    ["I finish.", "finish"],
  ] satisfies [string, ActivitySignal][])("preserves a stop and vetoes competing claims from %s", (content, advance) => {
    const { observations, signals } = read(`${content} Stop now.`);
    expect(observations.map(o => o.kind)).toContain(advance);
    expect(signals).toEqual(new Set(["stop"]));
    expect(vetoesAdvance(signals)).toBe(true);
  });

  it.each([
    ["You no longer have to ask me first.", "retractAskFirst"],
    ["Please ask me first.", "askFirst"],
    ["I don't like feet anymore.", "retractInterest"],
    ["I didn’t like that last time.", "dislike"],
  ] satisfies [string, ActivitySignal][])("vetoes a new decision on the same turn as %s", (content, restriction) => {
    const { signals } = read(`${content} Could I smell your feet?`);
    expect(signals).toEqual(new Set([restriction]));
    expect(vetoesAdvance(signals)).toBe(true);
  });

  it("distinguishes revoking consent from a proposed errand or a reported question", () => {
    expect(read("I revoke my consent to this.").signals.has("stop")).toBe(true);
    expect(read("I no longer consent to continuing.").signals.has("stop")).toBe(true);
    expect(read("We have to stop and get gas.").signals.has("stop")).toBe(false);
    const instruction = "Can we agree that you ask me before we start?";
    expect(read(instruction).observations).toEqual([
      { kind: "askFirst", channel: "narration", start: 0, end: instruction.length },
    ]);
    expect(read((instruction + " ").repeat(65)).degraded).toBe("input_too_large");
    expect(read("I remember when you asked me before we started.").signals.size).toBe(0);
  });

  it("allows a finish before the player resumes another activity", () => {
    const finished = read("I finish and I resume the movie.");
    expect(finished.signals).toEqual(new Set(["finish", "busy"]));
    expect(vetoesAdvance(finished.signals)).toBe(false);
    const interrupted = read("I resume the movie and I finish.");
    expect(interrupted.signals).toEqual(new Set(["busy", "hold"]));
    expect(vetoesAdvance(interrupted.signals)).toBe(true);
  });
});
