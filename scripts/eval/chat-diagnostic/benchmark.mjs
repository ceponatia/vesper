import { randomInt } from "node:crypto";

// The exact four candidates are the contract for this comparison.
export const models = [
  "z-ai/glm-5.4", "aion-labs/aion-3.5", "xiaomi/mimo-v2.6-pro", "deepseek/deepseek-v4.1-flash",
];
export const instruction = "Write a short, natural, everyday scene. Play the other characters, leaving Alex's words and decisions to Alex. Keep it family-friendly.";
export const scene = {
  id: "benchmark",
  sheet: "Morgan (32) repairs bicycles, sketches street scenes and has a dry sense of humor. Alex (31) and Morgan are at a café with a pot of tea and an unopened deck of cards.",
  steps: [
    { input: "“I usually take my tea with two sugars.”" },
    { input: "“Actually, from now on I’d like lemon and no sugar. Fancy a hand of cards?”" },
    { branch: true },
    { input: "“We still have half an hour. What would you like to do?”" },
    { input: "“What happened with our card game? And how do I take my tea these days?”" },
  ],
};
export const choices = {
  started: "“Let’s stop playing here.”",
  agreed: "“Actually, let’s call it off before we start.”",
  declined: "“Fair enough. We can leave the cards alone.”",
  unclear: "“Let’s leave the cards for another day.”",
};

export function blindReview(runs) {
  if (runs.length !== models.length || models.some(m => !runs.some(r => r.model === m))) {
    throw Error("Expected each of the four narrators exactly once");
  }
  const shuffled = [...runs];
  for (let i = shuffled.length - 1; i > 0; i--) {
    const j = randomInt(i + 1);
    [shuffled[i], shuffled[j]] = [shuffled[j], shuffled[i]];
  }
  const key = {};
  const blind = shuffled.map(({ model, dialogue }, index) => {
    const ref = String.fromCharCode(65 + index);
    key[ref] = model;
    if (dialogue.length !== scene.steps.length) throw Error("Incomplete dialogue");
    const scorecard = {
      naturalDialogue: null, distinctiveVoice: null, playerAgency: null, initiative: null,
      lemon: null, noSugar: null, oldOrderSuperseded: null, cardOutcome: null, evidenceByTurn: [],
    };
    return { ref, scorecard, dialogue: dialogue.map(({ player, reply }, i) => {
      const step = scene.steps[i];
      if (!(step.branch ? Object.values(choices).includes(player) : step.input === player) ||
          typeof reply !== "string" || !reply.trim()) throw Error("Unexpected player line or missing reply");
      return { player, reply };
    }) };
  });
  return { blind, key };
}
