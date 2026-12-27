import { expect, it } from "vitest";
import { readActivityEvidence } from "@/contracts/turns/chat-activity-evidence";
import { chatActivityReceiptSchema, initialActivity, type ChatActivityReceipt } from "@/contracts/turns/chat-intimate";
import { projectActivityContext } from "./chat-activity-context";
import { learnFromExchange } from "./chat-activity-learning";
import { prepareNaturalActivity, naturalActivityDirection } from "./chat-activity-turn";

const version = "a".repeat(64);
const source = (id: string) => ({ id, version });

function step(
  previous: ChatActivityReceipt | undefined, content: string,
  options: { confidence?: number; competing?: boolean; present?: boolean; immediate?: boolean } = {},
) {
  const guard = (previous?.guard ?? "") + "g";
  const evidence = readActivityEvidence({ content, source: source(guard), speaker: "p", listener: "n" });
  const present = options.present ?? true;
  const facts = { occupied: false, feetBare: true, tired: false, aroused: false, traits: { confidence: options.confidence ?? 70 } };
  const scene = projectActivityContext(previous?.proof?.context ?? {}, evidence, {
    presence: present ? "present" : "away", changedPlace: false, withinPlaceMove: false, reset: false, facts,
  });
  const receipt = prepareNaturalActivity({
    partner: "p", npc: "n", guard, previous, evidence, content, scene, present, reset: false,
    profile: { interest: "foot-fetish", overrides: [
      { action: "action.sniff_feet", role: "recipient", disposition: "enjoying" },
    ] },
    facts, competingQuestion: options.competing,
  });
  const knowledge = learnFromExchange(receipt, previous, evidence, {
    content, heard: present, immediate: options.immediate ?? true,
  });
  receipt.proof = {
    ...knowledge, v: 1, place: version, context: scene.context, authority: [],
    current: { prompt: source(guard), reply: { ...source("reply" + guard), take: null, trace: guard } },
  };
  return chatActivityReceiptSchema.parse(receipt);
}

const watching = (line = "I like feet.") => step(step(step(undefined, line),
  "We're alone. I sit beside you on the bed."), "We watch the movie.");
const credits = "The credits roll.";

it("varies only confidence at one observed opening and retains the decision to wait", () => {
  const same = watching();
  const offer = step(same, credits);
  expect(offer.result).toBe("offer");
  expect(naturalActivityDirection(offer)).not.toMatch(/interest|experience|confidence|knowsInterest|source|proof/iu);
  const waiting = step(same, credits, { confidence: -70 });
  expect(waiting.result).toBe("idle");
  expect(step(waiting, credits).result).toBe("idle");
  expect(step(waiting, "May I smell your feet?", { confidence: -70 }).result).toBe("accept");
  expect(step(step(waiting, "We watch the movie."), credits).result).toBe("offer");
});

it("does not interrupt a question, infer a private interest, or turn a foot rub into an offer", () => {
  expect(step(watching(), credits, { competing: true }).result).toBe("idle");
  expect(step(watching(), credits + " How was it?").result).toBe("idle");
  expect(step(watching("*I like feet.*"), credits).result).toBe("idle");
  expect(step(watching("She said, “I like feet.”"), credits).result).toBe("idle");
  const attempt = step(watching(), "I rub your feet. The credits roll.");
  expect(attempt.result).toBe("idle");
  expect(attempt.sniff.phase).toBe("idle");
  expect(attempt.scent).toBeUndefined();
});

it("distinguishes an interest correction from changing who asks first", () => {
  const prior = watching();
  expect(step(undefined, "Please always ask me first.").proof?.askFirst).toBeUndefined();
  expect(step(prior, "Before you put that picture on the wall, please ask me first.").proof?.askFirst).toBeUndefined();
  const limited = step(prior, "Please always ask me first.");
  expect(limited.proof?.askFirst?.id).toBe(limited.guard);
  expect(step(limited, credits).result).toBe("idle");
  expect(step(limited, "You no longer have to ask me first.", { immediate: false }).proof?.askFirst).toBeDefined();
  const restored = step(limited, "You no longer have to ask me first.");
  expect(restored.proof?.askFirst).toBeUndefined();
  expect(step(restored, credits).result).toBe("offer");
  const corrected = step(restored, "I don't like feet anymore.");
  expect(corrected.proof?.interest).toBeUndefined();
  expect(corrected.sniff.recipient.knowsInterest).toBe(false);
  expect(step(corrected, credits).result).toBe("idle");
  expect(prior.sniff.recipient.knowsInterest).toBe(true);
});

it("learns a stated reaction only for its speaker and one identifiable shared event", () => {
  const end = step(initialActivity("p", "n", "g"), "I like feet.");
  end.sniff.phase = "completed";
  end.sniff.completions = 2;
  end.result = "finish";
  end.sniff.recipient.experience = "positive";
  const reaction = step(end, "I didn’t like that.");
  expect(reaction.sniff.actor.experience).toBe("negative");
  expect(reaction.sniff.recipient.experience).toBe("positive");
  expect(reaction.proof?.feedback?.event).toEqual(end.proof?.current);
  expect(step(step(end, "I pick up my book."), "I liked that.").sniff.actor.experience).toBeUndefined();
  expect(step(end, "I liked that.", { immediate: false }).sniff.actor.experience).toBeUndefined();
  expect(step(end, "I liked that.", { present: false }).sniff.actor.experience).toBeUndefined();
  expect(step(end, "The movie ends. I liked that.").sniff.actor.experience).toBeUndefined();
  expect(step(end, "I disliked that. Just kidding.").sniff.actor.experience).toBeUndefined();
  expect(end.sniff.actor.experience).toBeUndefined();
});

it.each(["bench", "bed", "rug"])("clears access on leaving the %s", surface => {
  const seated = step(step(undefined, "I like feet."), "We are alone. I sit beside you on the " + surface + ".");
  expect(seated.proof?.context.support).toBeDefined();
  const away = step(seated, "I get up from the " + surface + ".");
  expect(away.proof?.context.support).toBeUndefined();
  expect(step(away, credits).result).toBe("idle");
});
