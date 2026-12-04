/** Published fixture IDs are versioned so a replay can retain its authored rules. */
const fixtures = [
  {
    id: "letters-at-the-door-v1",
    title: "Letters at the Door",
    characterName: "Iris",
    brief: "Help Iris deal with two letters before she heads out.",
    situation: "Iris is by the door with one addressed envelope and one unfinished letter. There’s time to post the envelope or help finish the letter, but not both.",
    clockMinutes: 20,
    choices: [
      {
        id: "post-envelope",
        label: "Post the addressed envelope",
        minutes: 5,
        summary: "The envelope is in the letterbox. Iris keeps the unfinished letter for tomorrow.",
      },
      {
        id: "finish-letter",
        label: "Help finish the letter",
        minutes: 8,
        summary: "The second letter is finished. Iris takes both envelopes to post tomorrow.",
      },
    ],
  },
] as const;

export function listPlaytestFixtures() {
  return fixtures.map(({ id, title, brief }) => ({ id, title, brief }));
}

export function findPlaytestFixture(id: string) {
  return fixtures.find((fixture) => fixture.id === id);
}

export type PlaytestFixture = (typeof fixtures)[number];
