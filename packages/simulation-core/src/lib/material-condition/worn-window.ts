import { composeSimulationId } from "../../contracts/identity";
import type { ItemLocus } from "../../contracts/materials";
import {
  itemConditionModifierSchema,
  itemConditionModifierAppliedEventSchema,
  itemConditionModifierEndedEventSchema,
  itemConditionRegistryByVersion,
  type ItemConditionModifierAppliedEvent,
  type ItemConditionModifierEndedEvent,
} from "../../contracts/material-condition";
import type { TriggerScheduledEvent } from "../../contracts/scheduler";
import type { BodyBranchMeta, BodyEventCommandContext } from "../bodies";
import { type ItemConditionView, toMeterIntegrationView } from "./integration";
import { deriveItemConditionModifierId, eventEnvelope } from "./events";
import { rearmItemConditionThresholdTrigger } from "./thresholds";

export const WORN_WINDOW_STACKING_GROUP = "worn-window" as const;

/**
 * The worn-window cleanliness modifier's rate — wearing applies a standard
 * negative rate_add modifier for the worn window, so a garment fouls only
 * while worn. It is signed POSITIVE here, not negative:
 * cleanliness's registry law targets 0 (fully soiled) at a zero base rate, so
 * composing a POSITIVE rate_add turns the drift into genuine approach-mode
 * decay toward that target. A target equal to the meter's own fresh value
 * (10 000) — the naive reading of "negative rate toward a fixed-10 000
 * target" — is inert under `integrateMeterValue`'s approach/flee mechanics:
 * "approach" stops the instant it reaches the target (nowhere left to go from
 * a standing start already there), and "flee" ties toward the ceiling when
 * value === target, so neither reading can ever move a fresh item at all. See
 * the registry doc comment in `@/contracts/simulation/material-condition`.
 * Net effect: (10 000 − 3 000) ÷ 250 = 28 — grimy from fresh in ~28
 * worn-hours.
 */
export const WORN_WINDOW_CLEANLINESS_RATE_ADD_FIXED_POINT = 250 as const;

function isWornLocus(locus: ItemLocus): boolean {
  return locus.kind === "worn";
}

export interface WornWindowTransitionResult {
  events: (ItemConditionModifierAppliedEvent | ItemConditionModifierEndedEvent | TriggerScheduledEvent)[];
  nextSequence: number;
}

/**
 * Given an `item_transferred` move whose from/to loci differ in worn-ness for
 * a condition-tracked item: donning applies the worn-window modifier, doffing
 * ends the live one — either way followed by cleanliness's threshold re-arm.
 * Untracked items (`condition` absent) and non-worn-ness-changing moves both
 * emit nothing. The caller (`resolveTransferItemFromView`) supplies the
 * event's own id as `causationId` and a running sequence counter.
 */
export function buildWornWindowTransition(input: {
  view: BodyBranchMeta;
  command: BodyEventCommandContext;
  itemId: string;
  fromLocus: ItemLocus;
  toLocus: ItemLocus;
  condition?: ItemConditionView;
  causationId: string;
  startSequence: number;
}): WornWindowTransitionResult {
  const noop = { events: [], nextSequence: input.startSequence };
  if (!input.condition) return noop;
  const wasWorn = isWornLocus(input.fromLocus);
  const isWorn = isWornLocus(input.toLocus);
  if (wasWorn === isWorn) return noop;

  const definition = itemConditionRegistryByVersion[input.condition.registryVersion]?.find(
    (candidate) => candidate.key === "cleanliness",
  );
  const rawState = input.condition.meters.find((candidate) => candidate.meterKey === "cleanliness");
  if (!definition || !rawState) return noop;
  const cleanlinessModifiers = input.condition.modifiers.filter(
    (modifier) => modifier.meterKey === "cleanliness",
  );

  const events: (ItemConditionModifierAppliedEvent | ItemConditionModifierEndedEvent | TriggerScheduledEvent)[] =
    [];
  let sequence = input.startSequence;
  let modifiersAfter = cleanlinessModifiers;

  if (isWorn) {
    const modifierId = deriveItemConditionModifierId(input.view.branchId, input.command.id, 0);
    const sourceEventId = composeSimulationId("event", [
      input.view.branchId,
      input.command.id,
      "worn-window-modifier",
    ]);
    const modifier = itemConditionModifierSchema.parse({
      id: modifierId,
      itemId: input.itemId,
      meterKey: "cleanliness",
      operation: {
        kind: "rate_add",
        ratePerHourFixedPoint: WORN_WINDOW_CLEANLINESS_RATE_ADD_FIXED_POINT,
      },
      stackingGroup: WORN_WINDOW_STACKING_GROUP,
      priority: 0,
      validFromStorySecond: input.view.storySecond,
      visibility: "obvious",
      sourceEventId,
    });
    events.push(
      itemConditionModifierAppliedEventSchema.parse({
        ...eventEnvelope(input.view, input.command, sequence, "worn-window-modifier-applied"),
        type: "item_condition_modifier_applied",
        causationId: input.causationId,
        actorIds: [],
        entityIds: [input.itemId],
        payload: { itemId: input.itemId, modifier },
      }),
    );
    sequence += 1;
    modifiersAfter = [...cleanlinessModifiers, modifier];
  } else {
    const live = cleanlinessModifiers.find(
      (modifier) =>
        modifier.stackingGroup === WORN_WINDOW_STACKING_GROUP &&
        modifier.validFromStorySecond <= input.view.storySecond &&
        (modifier.validUntilStorySecond === undefined ||
          input.view.storySecond < modifier.validUntilStorySecond),
    );
    if (live) {
      events.push(
        itemConditionModifierEndedEventSchema.parse({
          ...eventEnvelope(input.view, input.command, sequence, "worn-window-modifier-ended"),
          type: "item_condition_modifier_ended",
          causationId: input.causationId,
          actorIds: [],
          entityIds: [input.itemId],
          payload: { itemId: input.itemId, modifierId: live.id, basis: "doffed" },
        }),
      );
      sequence += 1;
      const validUntilStorySecond = Math.max(input.view.storySecond, live.validFromStorySecond + 1);
      modifiersAfter = cleanlinessModifiers.map((modifier) =>
        modifier.id === live.id
          ? itemConditionModifierSchema.parse({ ...modifier, validUntilStorySecond })
          : modifier,
      );
    }
  }

  if (events.length === 0) return noop;
  const causingEvent = events[0];
  if (!causingEvent) return noop;

  const rearm = rearmItemConditionThresholdTrigger({
    view: input.view,
    command: input.command,
    itemId: input.itemId,
    meterView: toMeterIntegrationView(definition, rawState, modifiersAfter),
    sequence,
    causationId: causingEvent.id,
    armedAtSequence: causingEvent.sequence,
  });
  if (rearm) {
    events.push(rearm);
    sequence += 1;
  }
  return { events, nextSequence: sequence };
}
