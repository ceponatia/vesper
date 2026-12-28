import { describe, expect, it } from "vitest";
import { DiagnosticCollector } from "@/contracts/diagnostics";
import { expectDiagnostics } from "@/test/diagnostics";
import { CHAT_QUESTION_TURNS } from "./chat-conversation";
import {
  contextualControl, contextualLabels, projectContextualInput, readContextualEvidence,
  type ContextInput, type ContextReader,
} from "./chat-contextual-reader";

const tea = { id: "offer:1", action: "tea" } as const;
const cards = { id: "offer:2", action: "cards" } as const;
const turn: ContextInput = {
  source: { id: "m", version: "new" }, content: "Sure", player: "p", npc: "n", pending: [tea],
};
const answer: ContextReader = packet => contextualLabels(packet, [{
  kind: "response", positive: true,
  referent: packet.pending[0]?.id, action: packet.pending[0]?.action,
}]);

function abstains(input: ContextInput, reader: ContextReader, code: string) {
  const sink = new DiagnosticCollector();
  const evidence = readContextualEvidence(input, reader, sink);
  expect(evidence).toMatchObject({ observations: [], degraded: code });
  expectDiagnostics(sink, [`chat.contextual.${code}`]);
}

describe("bounded contextual reading", () => {
  it.each([tea, cards])("grounds the same answer in the visible $action proposition", offer => {
    const input = { ...turn, pending: [offer] };
    const evidence = readContextualEvidence(input, answer);
    expect(evidence.observations).toMatchObject([{
      kind: "response", action: offer.action, referent: offer.id, positive: true, text: "Sure",
    }]);
    expect(readContextualEvidence(input, contextualControl("accept", offer.id))).toEqual(evidence);
  });

  it("never resolves a competing pair by list order or a missing question by guess", () => {
    for (const pending of [[tea, cards], [cards, tea], []]) {
      const result = readContextualEvidence({ ...turn, pending }, answer);
      expect(result.observations[0]?.kind).toBe("ambiguous");
      expect(result.observations[0]?.referent).toBeUndefined();
      expect(result.observations[0]?.positive).toBeUndefined();
    }
    abstains(turn, contextualControl("withdraw", cards.id), "stale");
  });

  it("keeps channel, ownership, conditions and exact Unicode offsets in authored order", () => {
    const content = '“☕ Maybe after dinner.” *I would like tea.* I pick up the deck. You pour tea. ((Start now.))';
    const evidence = readContextualEvidence({
      ...turn, content, objects: [{ id: "cards", action: "cards" }],
    }, packet => contextualLabels(packet, [
      { text: "☕ Maybe after dinner.", kind: "response", mode: "conditional", action: "tea",
        referent: tea.id, condition: "after-dinner" },
      { text: "I would like tea.", kind: "disclosure", channel: "thought", recipient: null },
      { text: "I pick up the deck.", kind: "self", channel: "action", action: "cards", object: "cards" },
      { text: "You pour tea.", kind: "self", channel: "action", actor: "n", action: "tea" },
      { text: "Start now.", kind: "start", channel: "ooc" },
    ]));
    expect(evidence.observations.map(o => [o.channel, o.actor, content.slice(o.start, o.end)])).toEqual([
      ["speech", "p", "☕ Maybe after dinner."], ["thought", "p", "I would like tea."],
      ["action", "p", "I pick up the deck."], ["action", "n", "You pour tea."], ["ooc", "p", "Start now."],
    ]);
    expect(evidence.observations[0]).toMatchObject({ mode: "conditional", condition: "after-dinner" });
    expect(evidence.observations[0]?.positive).toBeUndefined();
  });

  it("preserves irrealis, reported words and unsupported scope without assigning authority", () => {
    const content = 'Yesterday she said “Start.” I might leave. Let’s teleport.';
    const result = readContextualEvidence({ ...turn, content }, packet => contextualLabels(packet, [
      { text: "Start.", channel: "quotation", speaker: "n", mode: "historical", kind: "start" },
      { text: "I might leave.", kind: "scene", mode: "hypothetical", channel: "action" },
      { text: "Let’s teleport.", kind: "unsupported", actor: null },
    ]));
    expect(result.observations).toMatchObject([
      { channel: "quotation", mode: "historical", speaker: "n" },
      { channel: "action", mode: "hypothetical" }, { kind: "unsupported", actor: null },
    ]);
  });

  it("projects only bounded attributable context, dropping private and unrelated fields", () => {
    const count = 2 * CHAT_QUESTION_TURNS;
    const input = {
      ...turn, secrets: "hidden", question: "Tea?", pending: [{ ...tea, condition: "after-dinner", motive: "hidden" }],
      objects: [{ action: cards.action, id: "cards", holder: "p", info: "hidden" }],
      known: [{ action: "tea" as const, positive: true, trace: "hidden" }],
      history: Array.from({ length: count + 1 }, (_, i) => ({
        source: { id: String(i), version: "v" }, speaker: "n", memory: "hidden",
        content: i === 0 ? "hidden" : 'An unspoken hidden plan. *A hidden personal plan.* ((hidden)) "Welcome." ' + "A".repeat(700),
      })),
    };
    const packet = projectContextualInput(input);
    expect(packet?.history).toHaveLength(count);
    expect(packet?.history.every(line => line.content.length <= 512 && line.content.includes("Welcome."))).toBe(true);
    expect(packet).toMatchObject({
      question: "Tea?", pending: [{ condition: "after-dinner" }],
      objects: [{ holder: "p" }], known: [{ action: "tea", positive: true }],
    });
    expect(JSON.stringify(packet)).not.toContain("hidden");
    expect(input.history[1]?.content).toContain("hidden");
    abstains({ ...turn, history: [{ source: { id: "prior", version: "v" }, speaker: "other", content: "Hi." }] }, answer, "invalid_context");
    abstains({ ...turn, content: "a".repeat(8193) }, answer, "invalid_context");
  });

  it("rejects stale, forged, private, partial or reordered evidence as a unit", () => {
    const valid = readContextualEvidence(turn, answer);
    const observation = valid.observations[0];
    const altered = (patch: object): ContextReader => () => ({ ...valid, observations: [{ ...observation, ...patch }] });
    for (const patch of [{ start: undefined }, { end: 99 }, { text: "Yes!" }, { speaker: undefined },
      { action: "teleport" }, { permission: true }]) abstains(turn, altered(patch), "malformed");
    for (const patch of [{ speaker: "n" }, { recipient: "stranger" }, { object: "cards" }]) {
      abstains(turn, altered(patch), "unknown_entity");
    }
    abstains(turn, altered({ referent: cards.id }), "stale");
    abstains(turn, () => ({ ...valid, source: { id: "m", version: "old" } }), "stale");
    abstains(turn, packet => {
      packet.pending[0] = { ...cards };
      return answer(packet);
    }, "stale");
    expect(turn.pending).toEqual([tea]);
    for (const content of ["*Sure*", "((Sure))"]) {
      abstains({ ...turn, content }, packet => contextualLabels(packet, [{ kind: "response", text: "Sure" }]), "malformed");
    }
    abstains({ ...turn, content: '"I deal."' }, packet =>
      contextualLabels(packet, [{ kind: "start", text: "I deal.", channel: "action" }]), "malformed");
    abstains(turn, () => ({ ...valid, observations: [observation, observation] }), "malformed");
    abstains(turn, () => { throw new Error("reader failed"); }, "unavailable");
  });
});
