import {
  actorHasGarmentInstances, garmentBlueprintFor, garmentLookFingerprint, garmentPreviousBands,
  garmentReadout, wornGarmentInstances, type ChatGarmentStore, type GarmentCueState, type GarmentReadout,
} from "@/contracts";

/**
 * What one actor is WEARING, as the state-tools sheet and the admin inspector see
 * it: the presentation controls each garment
 * offers, the coverage they currently produce, and the material state they are in.
 * Bands and body-location ids only — raw fixed point never leaves the contract
 * layer.
 *
 * `atMinutes` is the chat clock to READ at: condition integrates to it lazily and
 * the result is not written back, so opening the sheet can never dry a garment.
 */
export function garmentReadoutsFor(
  store: ChatGarmentStore,
  actorId: string,
  atMinutes?: number,
  /**
   * Read bands hysteretically against what was last REPORTED (slice 4's
   * `previousBands`, whose durable home slice 6 promised to build). Absent ⇒ the
   * plain reading, which is what the inspector and the state sheet want; the
   * narrator path passes the store's cue memory so a value parked on a boundary
   * cannot alternate damp/wet between exchanges.
   */
  reportedBands?: GarmentCueState,
): GarmentReadout[] {
  return wornGarmentInstances(store, actorId).map((instance) =>
    garmentReadout(instance, garmentBlueprintFor(store, instance), {
      ...(atMinutes === undefined ? {} : { atMinutes }),
      ...(reportedBands === undefined ? {} : { previousBands: garmentPreviousBands(reportedBands, instance.id) }),
    }),
  );
}

/**
 * The GARMENT half of the `chat_look` identity key (audit OQ8), for the actors a
 * look render depicts. "" when no listed actor is modelled — which keeps a legacy
 * chat's key byte-identical to today's, so materializing a store never invalidates
 * a cached look on its own.
 */
export function chatGarmentLookKey(
  store: ChatGarmentStore,
  actorIds: readonly string[],
  atMinutes?: number,
  /**
   * The band memory to read hysteretically against. Defaults to the store's own —
   * the right answer for a live render. A pre/post COMPARISON must pin both sides
   * to one memory (see `chatGarmentLookChanged`), or the memory moving underneath
   * could read as the wardrobe moving.
   */
  reportedBands?: GarmentCueState,
): string {
  const modelled = actorIds.filter((actorId) => actorHasGarmentInstances(store, actorId));
  if (modelled.length === 0) return "";
  const bands = reportedBands ?? store.cues;
  return modelled
    .map((actorId) => garmentLookFingerprint(garmentReadoutsFor(store, actorId, atMinutes, bands)))
    .join("~");
}
