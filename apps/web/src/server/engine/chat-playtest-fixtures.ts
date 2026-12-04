import { ROOMMATE_SHOOT_ID } from "@/contracts/turns/roommate-shoot";

export const ROOMMATE_SHOOT_INVITATION = "Hey... weird question. You studied photography, right? I’m trying to do some promotional photos for my channel, but they look so amateur. Do you… think you could help me? If you’re not busy, I mean!";

/** Only currently launchable fixtures. Retired IDs remain in their saved rows. */
const fixtures = [
  {
    id: ROOMMATE_SHOOT_ID,
    title: "Before the Light Goes: The Roommate Shoot",
    brief: "An adult roommate asks for help with a photo shoot before the good window light goes.",
    situation: "Two adult roommates share a house. The roommate wants help with promotional portraits for her channel before the afternoon light goes. The player studied photography.",
    openingPlace: "the living room",
    openingMessage: [
      "The last of the afternoon light falls across the living room. You’re on the sofa when your roommate comes downstairs from her second-floor room. She stops at the foot of the stairs, her phone in both hands.",
      `"${ROOMMATE_SHOOT_INVITATION}"`,
    ].join("\n\n"),
    clockMinutes: 20,
    calendarHour: 16,
  },
] as const;

export function listPlaytestFixtures() {
  return fixtures.map(({ id, title, brief }) => ({ id, title, brief }));
}

export function findPlaytestFixture(id: string) {
  return fixtures.find((fixture) => fixture.id === id);
}

export type PlaytestFixture = (typeof fixtures)[number];
