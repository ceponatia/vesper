import type { CharacterProfile } from "@/contracts";
import { switchScenePlace } from "@/contracts/turns/chat-scene-memory";
import { initialRoommateShoot } from "@/contracts/turns/roommate-shoot";
import { newId } from "@/lib/ids";
import { characterChatMessages, characterChats, chatParticipants, chatPlaytestRuns, db } from "@/server/db";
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
    const scenario = seedChatScenario(profile, fixture.situation);
    await saveChatScenario(chatId, {
      ...scenario,
      sceneMemory: switchScenePlace(scenario.sceneMemory, fixture.openingPlace),
      clockMinutes: fixture.clockMinutes,
      calendarStart: { ...scenario.calendarStart, hour: fixture.calendarHour },
    }, undefined, tx);
    await persistChatState(chatId, characterId, seedChatState({
      ...profile,
      playerRelationship: {
        ...profile.playerRelationship,
        familiarity: "familiar",
        regard: "friendly",
        kind: "roommate",
        history: "You share a house; the player knows photography.",
        note: "",
        presented: undefined,
        looming: false,
      },
    }), tx);
    const openingId = newId();
    await tx.insert(characterChatMessages).values({
      id: openingId,
      chatId,
      speakerCharacterId: characterId,
      role: "assistant",
      content: fixture.openingMessage,
      meta: { scenarioOpening: true },
    });
    await tx.insert(chatPlaytestRuns).values({
      chatId,
      fixtureId: fixture.id,
      outcome: { ...initialRoommateShoot(), status: "invited", lastReplyId: openingId },
    });
  });
  return { id: chatId, memoryGroupId };
}
