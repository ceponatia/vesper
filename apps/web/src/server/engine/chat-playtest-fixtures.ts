import { ROOMMATE_SHOOT_ID } from "@/contracts/turns/roommate-shoot";

/** Only currently launchable fixtures. Retired IDs remain in their saved rows. */
const fixtures = [
  {
    id: ROOMMATE_SHOOT_ID,
    title: "Before the Light Goes: The Roommate Shoot",
    brief: "An adult roommate asks for help with a photo shoot before the good window light goes.",
    situation: "Two adult roommates share an apartment. The roommate wants help with promotional portraits for her channel before the afternoon light goes. The player studied photography.",
    clockMinutes: 20,
  },
] as const;

export function listPlaytestFixtures() {
  return fixtures.map(({ id, title, brief }) => ({ id, title, brief }));
}

export function findPlaytestFixture(id: string) {
  return fixtures.find((fixture) => fixture.id === id);
}

export type PlaytestFixture = (typeof fixtures)[number];
