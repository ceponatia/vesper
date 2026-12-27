import { describe, expect, it } from "vitest";
import { readActivityEvidence, requestedActivity, type ActivitySignal } from "./chat-activity-evidence";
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
});
