import { describe, expect, it, vi } from "vitest";
import {
  chatEvidenceCandidateIsHistorical,
  chatEvidenceCandidateFlags,
  chatEvidenceSentences,
  hasChatEvidenceNegation,
} from "@/lib/chat-input-evidence";

describe("chat input evidence primitives", () => {
  it("recognizes the full safe contraction family with straight, curly, or omitted apostrophes", () => {
    for (const text of [
      "haven't",
      "hasn’t",
      "hadnt",
      "isn't",
      "wasn’t",
      "werent",
      "wouldn't",
      "couldnt",
      "shouldn’t",
      "ain't",
    ]) {
      expect(hasChatEvidenceNegation(text), text).toBe(true);
    }
    expect(hasChatEvidenceNegation("I paint her portrait.")).toBe(false);
  });

  it("returns ordered evidence only from explicitly accepted message channels", () => {
    const input = 'I cross the room. "I touch her cheek." *I imagine touching her hair.* ((touch her eyes))';
    expect(chatEvidenceSentences(input, ["narration"])).toEqual([
      { kind: "narration", text: "I cross the room." },
    ]);
    expect(chatEvidenceSentences(input, ["narration", "speech"])).toEqual([
      { kind: "narration", text: "I cross the room." },
      { kind: "speech", text: "I touch her cheek." },
    ]);
  });

  it("marks perfect/history only at the candidate while preserving ordinary plain past", () => {
    const perfect = "I have gently touched her cheek before.";
    const plainPast = "I touched her cheek.";
    expect(chatEvidenceCandidateFlags(perfect, perfect.indexOf("touched")).historical).toBe(true);
    expect(chatEvidenceCandidateFlags(plainPast, plainPast.indexOf("touched")).historical).toBe(false);
  });

  it("normalizes only bounded candidate windows across a 100,000-character sentence", () => {
    const sentence = "x".repeat(100_000);
    const candidates = [1_000, 10_000, 25_000, 40_000, 55_000, 70_000, 85_000, 99_000];
    const replace = vi.spyOn(String.prototype, "replace");
    let normalizedChars = 0;
    const results: boolean[] = [];

    try {
      for (const candidate of candidates) results.push(chatEvidenceCandidateIsHistorical(sentence, candidate));
    } finally {
      normalizedChars = replace.mock.contexts.reduce<number>((total, receiver) => total + String(receiver).length, 0);
      replace.mockRestore();
    }
    expect(results).toEqual(candidates.map(() => false));
    expect(normalizedChars).toBeLessThanOrEqual(80 * candidates.length);
  });
});
