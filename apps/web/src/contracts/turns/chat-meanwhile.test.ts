import { describe, expect, it } from "vitest";
import {
  armMeanwhilePass,
  chatMeanwhileSchema,
  degradedChatMeanwhile,
  MEANWHILE_GATE_MINUTES,
  MEANWHILE_MAX_DEVELOPMENTS,
} from "./chat-meanwhile";

describe("armMeanwhilePass (ruling A — cumulative ≥ one story day since the last pass)", () => {
  it("arms on a days skip from a fresh chat, not on small skips", () => {
    expect(armMeanwhilePass(0, 4320)).toBe(true); // days
    expect(armMeanwhilePass(0, 540)).toBe(false); // one overnight
    expect(armMeanwhilePass(0, 1080)).toBe(false); // two overnights
    expect(armMeanwhilePass(0, 1620)).toBe(true); // three overnights accumulate past the gate
  });

  it("measures from the LAST pass, not the chat start", () => {
    expect(armMeanwhilePass(4320, 4320 + MEANWHILE_GATE_MINUTES - 1)).toBe(false);
    expect(armMeanwhilePass(4320, 4320 + MEANWHILE_GATE_MINUTES)).toBe(true);
  });
});

describe("chatMeanwhileSchema (degradation — a bad pass is an ordinary skip)", () => {
  it("caps developments and drops malformed rows without failing the parse", () => {
    const out = chatMeanwhileSchema.parse({
      developments: [
        { about: ["Nyx"], event: "closed the café alone; the espresso machine died" },
        { about: [], event: "" }, // malformed → drops
        { about: ["Nyx", "Kira", "Mira"], event: "went shopping" }, // about trims to 2
        { about: ["Kira"], event: "b" },
        { about: ["Mira"], event: "c" },
      ],
      whereabouts: [{ name: "Kira", where: "at her studio" }, null],
      note: "a quiet few days",
    });
    expect(out.developments.length).toBeLessThanOrEqual(MEANWHILE_MAX_DEVELOPMENTS);
    expect(out.developments[0]?.event).toContain("espresso");
    expect(out.developments[1]?.about).toEqual(["Nyx", "Kira"]);
    expect(out.whereabouts).toEqual([{ name: "Kira", where: "at her studio" }]);
  });

  it("degrades a wholly-bad blob to the empty pass", () => {
    expect(chatMeanwhileSchema.parse(42)).toEqual(degradedChatMeanwhile());
    expect(chatMeanwhileSchema.parse({})).toEqual(degradedChatMeanwhile());
  });
});
