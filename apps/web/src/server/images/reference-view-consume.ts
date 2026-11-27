import { diag, type DiagnosticSink } from "@/contracts/diagnostics";
import { readAppearanceRevision } from "@/contracts/images/appearance-revision";
import {
  referenceViewAngleById,
  referenceViewFaceVisibility,
  type ReferenceView,
  type ReferenceViewState,
} from "@/contracts";
import type { SceneFaceVisibility } from "@vesper/image-system/authoring";
import { failLostReferenceViewAsset, withLockedReferenceViewSet } from "./reference-view-store";

/**
 * **The one way a render gets a reference view's bytes.**
 *
 * The selection rule (`contracts/images/reference-views.ts`) says which slot a
 * shot wants; this says whether that slot may be sent, and hands over the bytes
 * if it may. Nothing else queries `kind: "reference_view"`, and nothing else
 * decides consumability: the five conditions live in `isConsumableReferenceView`
 * and reach here through the store's own summary, because a second reading of
 * "usable" is exactly how an unreviewed or stale view reaches a scene.
 *
 * **Every refusal is a value, and every refusal is ordinary.** A character with
 * no sheet, a slot nobody has reviewed, a view whose portrait moved on, an asset
 * whose bytes will not read — all of them mean the render proceeds exactly as it
 * does today, anchored on the front-facing portrait, with an INFO diagnostic
 * naming which of them it was. A missing view may never become a missing image.
 *
 * **Only a WANTED view is ever reported.** A shot whose angle the sheet has no
 * view for never reaches this module: nothing was wanted, the front anchor is
 * the right answer rather than a fallback, and a line on every ordinary chat
 * scene would bury the misses that are worth reading. What is reported here is
 * the narrower and more useful claim — this render asked for a view and could
 * not have it.
 */

/** A view was wanted and there was none to send. INFO: this is the ordinary path, not a fault. */
export const REFERENCE_VIEW_UNAVAILABLE = "images.reference_views.view_unavailable";

/**
 * A consumable view existed and the model's reference capacity had no room for
 * it. Also INFO, and for the same reason: the render is the one it would have
 * made without the sheet, which is a picture rather than an incident.
 */
export const REFERENCE_VIEW_DROPPED_FOR_CAPACITY = "images.reference_views.dropped_for_capacity";

/**
 * Why a wanted view was not sent.
 *
 * Seven of the eight are the projected slot states, renamed only where the store's
 * word would read wrong to a render operator (`missing` ⇒ `none_built`); the
 * eighth is the asset read failing under a slot that projected `approved`.
 */
export type ReferenceViewUnavailableReason =
  | "none_built"
  | "stale"
  | "rejected"
  | "unreviewed"
  | "pending"
  | "failed"
  | "ineligible"
  | "missing_bytes";

export type LoadConsumableReferenceViewResult =
  | {
      readonly ok: true;
      /** The slot's approved current attempt these bytes belong to. */
      readonly attemptId: string;
      /**
       * That attempt's LINEAGE (`referenceViewLineageId`) — what a view built
       * FROM this one records as its upstream (`upstream_view_id`), so restoring
       * the attempt revives what was built from it.
       */
      readonly lineageId: string;
      /** The view asset — the bytes the render sends. */
      readonly imageId: string;
      readonly buffer: Buffer;
      /** The accepted portrait this view was derived from — the pack's own identity source. */
      readonly sourceImageId: string;
      /** How much of the face this angle shows; `hidden` is what earns the anchor substitution. */
      readonly faceVisibility: SceneFaceVisibility;
      /**
       * The appearance this view DEPICTS — the revision of the cut it was
       * rendered from, stamped on its own asset row (issue #551).
       *
       * A view can be perfectly consumable and still predate an appearance
       * change: consumability asks whether the view was rendered from the
       * portrait the character has accepted right now, and the portrait itself
       * is exactly the thing that can be out of date. Null for a view built
       * before this contract existed, and for an uploaded one.
       */
      readonly appearanceRevision: string | null;
    }
  | { readonly ok: false; readonly reason: ReferenceViewUnavailableReason };

/** The store's slot state as the reason a render reports. */
function reasonOf(state: ReferenceViewState): ReferenceViewUnavailableReason {
  switch (state) {
    case "missing":
      return "none_built";
    case "approved":
      // Unreachable through the consumability rule — `approved` IS consumable,
      // and a consumable slot has an asset and an accepted portrait. Answered as
      // `stale` anyway, because a slot projecting `approved` with nothing behind
      // it is a row the owner repairs by building it again.
      return "stale";
    case "stale":
    case "rejected":
    case "unreviewed":
    case "pending":
    case "failed":
    case "ineligible":
      return state;
  }
}

export interface LoadConsumableReferenceViewInput {
  readonly ownerId: string;
  readonly characterId: string;
  readonly view: ReferenceView;
  readonly sink?: DiagnosticSink;
}

/**
 * This character's view for one slot, if it may be sent.
 *
 * Owner-scoped through the store and the byte reader alike, so a foreign
 * character is indistinguishable from one with no views — the same rule every
 * character surface keeps.
 *
 * One read answers both questions the caller has: the set carries the slot's
 * `consumable` verdict AND the portrait it is measured against. They are not two
 * facts here — a consumable view is by definition one rendered from the portrait
 * the character has accepted right now — so the accepted pointer IS the view's
 * source, and reading the row again to confirm it would only create a window in
 * which the two could disagree.
 */
export async function loadConsumableReferenceView(
  input: LoadConsumableReferenceViewInput,
): Promise<LoadConsumableReferenceViewResult> {
  const { ownerId, characterId, view, sink } = input;
  const refuse = (reason: ReferenceViewUnavailableReason): LoadConsumableReferenceViewResult => {
    sink?.push(
      diag("info", REFERENCE_VIEW_UNAVAILABLE, `no ${view.angle} / ${view.wardrobe} reference view is available (${reason})`, {
        context: { characterId, angle: view.angle, wardrobe: view.wardrobe, reason },
      }),
    );
    return { ok: false, reason };
  };

  // The locked read also hands back an approved view's asset whose bytes would
  // not read. It is settled after the lock is released: if its file is gone,
  // the asset fails the way the image sweep fails it, so the view stops reading
  // approved and the views built from it wait instead of being charged again
  // for an upstream that cannot be sent.
  const read = await withLockedReferenceViewSet(characterId, ownerId, sink, async ({ set, readReadyAsset }): Promise<{
    loaded: LoadConsumableReferenceViewResult;
    unreadImageId: string | null;
  }> => {
    // The profile plan, accepted portrait, attempt, and asset row are read under
    // the same character lock. An apparent-age save cannot cross this read and
    // let an old approved bare image escape after it became ineligible.
    const summary = set.views.find((entry) => entry.angle === view.angle && entry.wardrobe === view.wardrobe);
    // A slot the registry no longer carries is a slot the set never reports; the
    // selection could only have named it from a registry this build does not have.
    if (summary === undefined) return { loaded: refuse("none_built"), unreadImageId: null };
    if (!summary.consumable || summary.imageId === null || summary.attemptId === null || set.acceptedImageId === null) {
      return { loaded: refuse(reasonOf(summary.state)), unreadImageId: null };
    }

    const asset = await readReadyAsset(summary.imageId);
    if (asset === null) return { loaded: refuse("missing_bytes"), unreadImageId: summary.imageId };

    const angle = referenceViewAngleById(view.angle);
    const loaded: LoadConsumableReferenceViewResult = {
      ok: true,
      attemptId: summary.attemptId,
      lineageId: summary.lineageId ?? summary.attemptId,
      imageId: summary.imageId,
      buffer: asset.buffer,
      sourceImageId: set.acceptedImageId,
      appearanceRevision: readAppearanceRevision(asset.meta, characterId),
      // An angle the registry dropped promises no face — the fail-closed answer
      // the registry itself gives, rather than a second mapping here.
      faceVisibility: angle === undefined ? "hidden" : referenceViewFaceVisibility(angle),
    };
    return { loaded, unreadImageId: null };
  });
  if (read.unreadImageId !== null) await failLostReferenceViewAsset(read.unreadImageId, ownerId);
  return read.loaded;
}
