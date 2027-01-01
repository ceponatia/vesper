import type { SimCommandBody } from "@/contracts/world/player-command";

interface PlayerCommandChat {
  branchId: string;
  playerActorId: string;
  primaryActorId: string;
  owned: { chat: { id: string } };
}

export interface CommandContext {
  sim: PlayerCommandChat;
  chatId: string;
  userId: string;
  command: SimCommandBody;
  requestId: string;
  /**
   * The branch clock captured when this request FIRST started — a relative command
   * anchors its absolute target to this so a crash-remnant re-execution lands the
   * same clock (never advancing twice).
   */
  startedStorySecond: number;
}

export function simPlayerEnvelope(sim: PlayerCommandChat, userId: string, commandId: string) {
  return {
    id: commandId,
    branchId: sim.branchId,
    expectedVersion: 0,
    idempotencyKey: commandId,
    principal: { kind: "player" as const, principalId: userId, controlledActorIds: [sim.playerActorId] },
    submittedAtWallClock: new Date().toISOString(),
    correlationId: `sim-${sim.owned.chat.id}`,
    schemaVersion: 1,
  };
}

export interface CommandExecution {
  sim: PlayerCommandChat;
  chatId: string;
  userId: string;
  startedStorySecond: number;
  stepEnvelope: (step: string) => ReturnType<typeof simPlayerEnvelope>;
  beatDedupeId: string;
}

export type CommandOf<Kind extends SimCommandBody["kind"]> = Extract<SimCommandBody, { kind: Kind }>;
