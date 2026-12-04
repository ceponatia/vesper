import { and, eq, isNull } from "drizzle-orm";
import type { CharacterProfile } from "@/contracts";
import { playtestOutcomeSchema, type PlaytestOutcome, type PlaytestRun } from "@/contracts/turns/chat-playtest";
import { newId } from "@/lib/ids";
import { characterChats, characters, chatParticipants, chatPlaytestRuns, db } from "@/server/db";
import { findPlaytestFixture, type PlaytestFixture } from "./chat-playtest-fixtures";
import { seedChatScenario } from "./chat-state/seed";
import { saveChatScenario } from "./chat-state/store";
import { chatExchangeLockKey, tryKeyedLock } from "./keyed-lock";

function runView(fixture: PlaytestFixture, chatId: string, characterName: string, clockMinutes: number, outcome: PlaytestOutcome | null): PlaytestRun {
  const { id, title, brief, situation } = fixture;
  return {
    chatId,
    fixture: { id, title, brief },
    characterName,
    situation,
    clockMinutes: outcome?.clockMinutes ?? clockMinutes,
    actions: outcome === null ? fixture.choices.map(({ id: actionId, label, minutes }) => ({ id: actionId, label, minutes })) : [],
    outcome,
  };
}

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
    await tx.insert(chatPlaytestRuns).values({ chatId, fixtureId: fixture.id });
  });
  return { id: chatId, memoryGroupId };
}

class InvalidPlaytestReceipt extends Error {
  constructor() {
    super("Invalid saved playtest receipt");
  }
}

function readOutcome(value: unknown): PlaytestOutcome | null {
  if (value === null) return null;
  const parsed = playtestOutcomeSchema.safeParse(value);
  if (!parsed.success) throw new InvalidPlaytestReceipt();
  return parsed.data;
}

function ownedRun(writer: Pick<ReturnType<typeof db>, "select">, ownerId: string, chatId: string, activeOnly = true) {
  return writer.select({
    fixtureId: chatPlaytestRuns.fixtureId,
    outcome: chatPlaytestRuns.outcome,
    clockMinutes: characterChats.clockMinutes,
    characterName: characters.name,
  })
    .from(chatPlaytestRuns)
    .innerJoin(characterChats, eq(characterChats.id, chatPlaytestRuns.chatId))
    .innerJoin(chatParticipants, and(eq(chatParticipants.chatId, characterChats.id), eq(chatParticipants.sort, 0)))
    .innerJoin(characters, eq(characters.id, chatParticipants.characterId))
    .where(and(
      eq(characterChats.id, chatId),
      eq(characterChats.ownerId, ownerId),
      eq(characterChats.engineAuthority, "legacy_chat"),
      activeOnly ? isNull(characterChats.archivedAt) : undefined,
    ))
    .limit(1);
}

export async function getPlaytest(ownerId: string, chatId: string): Promise<PlaytestRun | null> {
  const [row] = await ownedRun(db(), ownerId, chatId, false);
  const fixture = row && findPlaytestFixture(row.fixtureId);
  if (!row || !fixture) return null;
  return runView(fixture, chatId, row.characterName, row.clockMinutes, readOutcome(row.outcome));
}

type ActionResult = { kind: "accepted"; run: PlaytestRun } | { kind: "missing" | "unavailable" | "busy" };

export async function choosePlaytestAction(ownerId: string, chatId: string, actionId: string): Promise<ActionResult> {
  // Authorize before using the shared exchange lock; another account must not
  // learn the activity of a chat they cannot read. Recheck inside the write.
  const [owned] = await ownedRun(db(), ownerId, chatId);
  if (!owned) return { kind: "missing" };
  const held = tryKeyedLock(chatExchangeLockKey(chatId), () => db().transaction(async (tx): Promise<ActionResult> => {
    const [row] = await ownedRun(tx, ownerId, chatId).for("update", { of: characterChats });
    const fixture = row && findPlaytestFixture(row.fixtureId);
    if (!row || !fixture) return { kind: "missing" };
    const previous = readOutcome(row.outcome);
    if (previous) {
      return previous.actionId === actionId
        ? { kind: "accepted", run: runView(fixture, chatId, row.characterName, row.clockMinutes, previous) }
        : { kind: "unavailable" };
    }
    const choice = fixture.choices.find((candidate) => candidate.id === actionId);
    if (!choice) return { kind: "unavailable" };

    const outcome: PlaytestOutcome = {
      actionId,
      summary: choice.summary,
      clockMinutes: row.clockMinutes + choice.minutes,
    };
    await tx.update(chatPlaytestRuns).set({ outcome }).where(eq(chatPlaytestRuns.chatId, chatId));
    await tx.update(characterChats).set({
      clockMinutes: outcome.clockMinutes,
      premise: `${fixture.brief}\n\nThe choice is settled. What happened: ${outcome.summary}`,
    }).where(eq(characterChats.id, chatId));
    return { kind: "accepted", run: runView(fixture, chatId, row.characterName, outcome.clockMinutes, outcome) };
  }));
  return held ?? { kind: "busy" };
}
