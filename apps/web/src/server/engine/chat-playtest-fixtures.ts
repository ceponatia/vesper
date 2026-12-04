/** Published fixture IDs are versioned so a replay can retain its authored rules. */
const fixtures = [
  {
    id: "letters-at-the-door-v1",
    title: "Letters at the Door",
    brief: "Help with two letters before it’s time to leave.",
    situation: "At the door, your companion has one addressed envelope and one unfinished letter. There’s time to post the envelope or help finish the letter, but not both.",
    clockMinutes: 20,
    choices: [
      {
        id: "post-envelope",
        label: "Post the addressed envelope",
        minutes: 5,
        summary: "The envelope is in the letterbox. The unfinished letter can wait until tomorrow.",
      },
      {
        id: "finish-letter",
        label: "Help finish the letter",
        minutes: 8,
        summary: "The second letter is finished. Both envelopes will be posted tomorrow.",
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
