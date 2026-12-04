import type { CharacterProfile } from "@/contracts";
import { initialRoommateShoot } from "@/contracts/turns/roommate-shoot";
import { newId } from "@/lib/ids";
import { characterChats, chatParticipants, chatPlaytestRuns, db } from "@/server/db";
import type { PlaytestFixture } from "./chat-playtest-fixtures";
import { seedChatScenario, seedChatState } from "./chat-state/seed";
import { persistChatState, saveChatScenario } from "./chat-state/store";

export async function startPlaytest(input: {
  ownerId: string;
  characterId: string;
  profile: CharacterProfile;
  fixture: PlaytestFixture;
  title?: string;
}) {
  const { ownerId, characterId, profile, fixture } = input;
  const chatId = newId();
  const memoryGroupId = newId();
  await db().transaction(async (tx) => {
    await tx.insert(characterChats).values({ id: chatId, ownerId, title: input.title || fixture.title });
    await tx.insert(chatParticipants).values({ chatId, characterId, memoryGroupId, sort: 0 });
    await saveChatScenario(chatId, {
      ...seedChatScenario(profile, fixture.situation),
      clockMinutes: fixture.clockMinutes,
    }, undefined, tx);
    await persistChatState(chatId, characterId, seedChatState({
      ...profile,
      playerRelationship: {
        ...profile.playerRelationship,
        familiarity: "familiar",
        regard: "friendly",
        kind: "roommate",
        history: "You share an apartment; the player knows photography.",
        note: "",
        presented: undefined,
        looming: false,
      },
    }), tx);
    await tx.insert(chatPlaytestRuns).values({ chatId, fixtureId: fixture.id, outcome: initialRoommateShoot() });
  });
  return { id: chatId, memoryGroupId };
}
