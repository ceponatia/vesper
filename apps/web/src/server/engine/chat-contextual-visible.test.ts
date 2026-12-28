import { describe, expect, it } from "vitest";
import { contextActions } from "@vesper/simulation-core/contracts/activities";
import { parseSegments } from "@/lib/segmenter";
import { renderContextualSpeech } from "@/contracts/turns/chat-contextual-speech";
import { contextualDirection, contextualVisible } from "./chat-contextual-visible";

const scope = {
  speaker: "npc", audience: "player", proposition: "offer:1",
  conditions: [], phase: "offered", voice: "plain", action: "tea",
};

describe("protected solo speech", () => {
  it.each(contextActions)("attributes both %s voices to the NPC without changing the question", action => {
    const acts = ["warm", "plain"].map(voice => {
      const act = renderContextualSpeech({ ...scope, voice, action });
      if (!act) throw new Error("Unrenderable registered action");
      const text = `A smile flickers.\n\n${act.line}`;
      expect(contextualDirection(act)).toContain(act.line);
      expect(contextualVisible(act, text)).toBe(true);
      expect(parseSegments(text, ["Kai"], { attributeStandaloneQuotes: true }).at(-1)?.speaker).toBe("Kai");
      return act;
    });
    expect(acts[0]?.line).not.toBe(acts[1]?.line);
  });

  it("rejects missing, altered, contradicted, duplicated or misattributed lines and forged metadata", () => {
    const act = renderContextualSpeech(scope);
    if (!act) throw new Error("Expected tea");
    for (const reply of [
      "She offers tea.", "“Would you like coffee instead?”", `[Player] ${act.line}`,
      `You say yes.\n${act.line}`, `${act.line}\n“Actually, forget it.”`, `${act.line}\n${act.line}`,
    ]) expect(contextualVisible(act, reply), reply).toBe(false);
    expect(contextualVisible({ ...act, action: "cards" }, act.line)).toBe(false);
    expect(contextualVisible({ ...act, audience: act.speaker }, act.line)).toBe(false);
  });

  it("never drops or interpolates an unsupported condition", () => {
    const pending = { ...scope, phase: "conditional" };
    expect(renderContextualSpeech(pending)).toBeUndefined();
    expect(renderContextualSpeech({ ...pending, conditions: ["unknown"] })).toBeUndefined();
    expect(renderContextualSpeech({ ...pending, conditions: ["after-dinner"] })?.line).toContain("after dinner");
  });
});
