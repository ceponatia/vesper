import { describe, expect, it } from "vitest";
import {
  advanceConversation,
  attributableQuestion,
  emptyConversation,
  prepareConversation,
  type ConversationPresence,
  type ConversationState,
} from "./chat-conversation";

const turn = (
  state: ConversationState,
  playerContent: string,
  options: { presence?: ConversationPresence; storyteller?: boolean; moved?: boolean; otherSpeakersPossible?: boolean } = {},
) => prepareConversation(state, {
  npcName: "Nora", npcAliases: ["Nor"], playerName: "Riley",
  playerContent, presence: "present", storyteller: false, moved: false, otherSpeakersPossible: false,
  ...options,
});
const pasta = 'Nora asks you, "Pasta or leftovers?"';
const waiter = "Nora leaves the pot simmering.";
const first = () => advanceConversation(turn(emptyConversation(), ""), pasta, "Nora", "Riley", "present");

describe("conversation lifecycle and current evidence are independent", () => {
  it("keeps mere presence quiet, accepts marked directed questions, and leaves uncertainty unknown", () => {
    const none = emptyConversation();
    expect(turn(none, "I walk into the kitchen.", { moved: true })).toMatchObject({ state: { mode: "none" }, signal: "moved_only" });
    expect(turn(none, "Where are the keys?")).toMatchObject({ state: { mode: "none" }, signal: "unknown" });
    expect(turn(none, '"Where are the keys?"')).toMatchObject({ state: { mode: "active" }, signal: "addressed" });
    expect(turn(none, '"Why is the door locked?"').signal).toBe("addressed");
    expect(turn(none, '"Where are the keys?"', { otherSpeakersPossible: true }).signal).toBe("unknown");
    expect(turn(none, 'I ask Nor, "Where are the keys?"', { otherSpeakersPossible: true }).signal).toBe("addressed");
    expect(turn(none, 'I remember asking, "Nora, where are the keys?"').signal).toBe("unknown");
    expect(turn(none, 'I ask Nora, "Where are the keys?"', { storyteller: true }).signal).toBe("unknown");
    expect(turn(none, 'I ask Nora, "Where are the keys?"', { presence: "unknown", moved: true }).signal).toBe("moved_only");
    expect(turn(none, "I nod and glance over.").signal).toBe("nonverbal");
  });

  it("offers exactly the next three successful story turns, including the third, without refreshing on a repeat", () => {
    const q = first();
    expect(q).toMatchObject({ mode: "active", pending: { turnsLeft: 3 } });
    expect(turn(q, '"Pasta."')).toMatchObject({ signal: "answered", state: { pending: null } });
    expect(turn(q, "Pasta").signal).toBe("unknown");
    expect(turn(q, '"maybe pasta"').signal).toBe("unknown");
    expect(advanceConversation(turn(q, "((OOC clarification))"), waiter, "Nora", "Riley", "present")).toEqual(q);

    const second = advanceConversation(turn(q, "I wait."), pasta, "Nora", "Riley", "present");
    expect(second.pending?.turnsLeft).toBe(2);
    const third = advanceConversation(turn(second, "The clock chimes."), waiter, "Nora", "Riley", "present");
    expect(third.pending?.turnsLeft).toBe(1);
    const answered = turn(third, '"The pasta, please."');
    expect(answered.signal).toBe("answered");
    expect(advanceConversation(answered, pasta, "Nora", "Riley", "present").pending).toBeNull();
    expect(advanceConversation(turn(third, ""), waiter, "Nora", "Riley", "present").pending).toBeNull();
  });

  it("replaces only with a different genuine question, pauses on confirmed separation, and does not resume on return", () => {
    const state = first();
    const moved = turn(state, "We walk into the hall.", { moved: true, presence: "unknown" });
    const together = advanceConversation(moved, waiter, "Nora", "Riley", "unknown");
    expect(together).toMatchObject({ mode: "active", pending: { turnsLeft: 2 } });
    const paused = advanceConversation(turn(together, "", { presence: "away" }), waiter, "Nora", "Riley", "away");
    expect(paused).toMatchObject({ mode: "paused", pending: { turnsLeft: 1 } });
    expect(turn(paused, "I return.")).toMatchObject({ state: { mode: "paused" }, reason: "still_paused" });
    const resumed = turn(paused, '"Nora, I need to ask you something."');
    expect(resumed.state.mode).toBe("active");
    expect(advanceConversation(resumed, 'Nora asks you, "Which door is open?"', "Nora", "Riley", "present")).toEqual({
      mode: "active", pending: { text: "Which door is open?", turnsLeft: 3 },
    });
    expect(advanceConversation(turn(state, '"Let’s stop talking for now."'), pasta, "Nora", "Riley", "present"))
      .toEqual(emptyConversation());
  });
});

describe("pending text requires attribution and genuine question evidence", () => {
  it.each([
    ['Nora asks you, “Pasta or leftovers?”', "Pasta or leftovers?"],
    ['Nora asks you, "Which door is open?"\nNora asks Riley, "Which key fits?"', "Which key fits?"],
    ['[Nora] "Riley, which way did they go?"', "which way did they go?"],
    ['[Nora] "Where did they go?"', null],
    ['"Which way did they go?"', null],
    ['Nora recalls, "Which way did they go?"', null],
    ['Nora asks you rhetorically, "Who cares?"', null],
    ['Nora asks you, "Who cares?"', null],
    ['Nora asks you, "What if we left the building?"', null],
    ['((Nora asks you, "Which way did they go?"))', null],
    ['*Nora asks you, "Which way did they go?"*', null],
    ['Riley asks Nora, "Which way did they go?"', null],
  ])("screens %s", (reply, expected) => expect(attributableQuestion(reply, "Nora", "Riley")).toBe(expected));
});
