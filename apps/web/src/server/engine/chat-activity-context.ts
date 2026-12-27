import { vetoesAdvance, type ActivityEvidence, type ActivitySource } from "@/contracts/turns/chat-activity-evidence";
import type { ChatIntimateFacts } from "./chat-intimate-facts";

/** Missing proof means unknown. Temporary staging stays separate from the pair's history. */
export interface ActivityContext {
  privacy?: ActivitySource;
  support?: ActivitySource;
  close?: ActivitySource;
  separated?: boolean;
  attention?: "busy" | "paused";
}

export interface ActivitySituation {
  presence: "present" | "unknown" | "away";
  changedPlace: boolean;
  withinPlaceMove: boolean;
  reset: boolean;
  facts: Pick<ChatIntimateFacts, "occupied" | "feetBare">;
}

export function projectActivityContext(previous: ActivityContext, evidence: ActivityEvidence, now: ActivitySituation) {
  const { signals, source } = evidence;
  const separated = now.presence !== "present" || now.changedPlace || signals.has("apart");
  // A solo move is not evidence that the NPC followed. Even the next
  // normal "present" default needs an explicit shared position to recover.
  const rejoined = now.presence === "present" && signals.has("together") && signals.has("close") && signals.has("support");
  const absent = separated || (!!previous.separated && !rejoined);
  const invalid = now.reset || !!evidence.degraded || absent;
  const context: ActivityContext = invalid ? {} : { ...previous };
  if (absent) context.separated = true;
  const moved = now.withinPlaceMove || signals.has("back");
  const finish = evidence.observations.find(o => o.kind === "finish");
  const departure = evidence.observations.find(o => o.kind === "back");
  const ending = signals.has("finish") && finish && departure && finish.start <= departure.start &&
    !invalid && !signals.has("public") && !signals.has("rub");
  if (moved) {
    delete context.close;
    delete context.support;
  }
  if (!invalid) {
    if (signals.has("public")) delete context.privacy;
    if (signals.has("private")) context.privacy = source;
    if (signals.has("support")) context.support = source;
    if (signals.has("close")) context.close = source;
    if (rejoined) delete context.separated;
    for (const { kind } of evidence.observations) {
      if (kind === "busy" || kind === "rub") context.attention = "busy";
      if (kind === "pause") context.attention = "paused";
    }
  }
  const positioned = !!context.support && !!context.close;
  const available = !invalid && !now.facts.occupied && !signals.has("rub");
  const ready = available && positioned && !!context.privacy && now.facts.feetBare;
  // A single break can be described repeatedly. Re-arm by attending to
  // something else first, not by repeating the same gesture or waiting.
  const opening = ready && context.attention === "paused" && previous.attention !== "paused" &&
    signals.has("pause") && !vetoesAdvance(signals);
  return { context, positioned, available, ready, opening, ending: ending ? previous : undefined };
}
