import { mergeSceneMemory, mergeSupportingCast } from "@/contracts";
import type { ChatExtractionResult } from "../chat-memory";
import type { FinalizeChatStateInput } from "./finalize-types";

type FoldFinalizationNarrativeInput = Pick<
  FinalizeChatStateInput,
  "scenario"
  | "playerName"
  | "characterName"
  | "roster"
>;

export function foldFinalizationNarrative(
  input: FoldFinalizationNarrativeInput,
  archivist: ChatExtractionResult,
) {
  // Scene memory: reconcile the archivist's `scene` proposal onto the pre-turn memory (the
  // deterministic movement switch already applied to `scenario.sceneMemory` before the
  // prompt built). A degraded / empty proposal is a no-op, so the memory only ever accretes
  // what the fiction established — never re-establishing an unchanged setting.
  const sceneMemory = archivist.value
    ? mergeSceneMemory(input.scenario.sceneMemory, archivist.value.scene)
    : input.scenario.sceneMemory;

  // Supporting cast: same accrete-only shape as the
  // scene merge — a degraded/empty proposal is a no-op, and roster members + the
  // player can never be minted as cast entries (full characters stay full characters).
  const supportingCast = archivist.value
    ? mergeSupportingCast(input.scenario.supportingCast, archivist.value.cast, [
        input.playerName,
        input.characterName,
        ...(input.roster?.map((m) => m.name) ?? []),
      ])
    : input.scenario.supportingCast;

  return { sceneMemory, supportingCast };
}

export type FinalizationNarrative = ReturnType<typeof foldFinalizationNarrative>;
