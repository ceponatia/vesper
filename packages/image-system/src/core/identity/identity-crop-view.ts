import type { SourcePixelCrop } from "./identity-pack";
import { heuristicCropV1, type NormalizedCrop, type SourceDimensions } from "./identity-pack-crop";
import { IDENTITY_CROP_POLICY_V1, type IdentityCropPolicy } from "./identity-pack-policy";

/**
 * Pure view geometry for the owner's face-crop editor
 * (components/characters/identity-crop-dialog.tsx). No DOM, no IO — the component
 * feeds it pointer coordinates and gets a selection back, exactly as
 * `crop.ts` serves the avatar dialog.
 *
 * The editor's state is a SQUARE in integer source pixels, never in display or
 * normalized units. Display pixels change with the viewport and normalized units
 * change meaning when the source is re-encoded at another size; source pixels are
 * what the server stores and validates (`identity-pack-crop.ts`), so keeping the
 * editor in the same space means the preview and the saved crop cannot disagree
 * about anything except rounding.
 *
 * Nothing here is authoritative. Every rule enforced below (bounds, squareness,
 * minimum side) is enforced again server-side against the real source bytes; this
 * exists so the user is not offered a rectangle that is going to be refused.
 *
 * The editor also has a VIEW transform (#667: zoom in to see a small face well
 * enough to frame it tightly, and pan while zoomed) — see "Zoom and pan" below.
 * It never changes what a source pixel is; it only changes how many display
 * pixels represent one.
 */

/** The editor's selection: a square, in integer source pixels. */
export interface IdentitySquareSelection {
  left: number;
  top: number;
  side: number;
}

/** A size in CSS/display pixels. */
export interface DisplayBox {
  width: number;
  height: number;
}

/** A point or delta in either space — the caller keeps track of which. */
export interface ViewPoint {
  x: number;
  y: number;
}

/** The resize grips, named for the corner they live on. */
export const identityCropHandles = ["nw", "ne", "se", "sw"] as const;
export type IdentityCropHandle = (typeof identityCropHandles)[number];

function isPositive(value: number): boolean {
  return Number.isFinite(value) && value > 0;
}

function clamp(value: number, lo: number, hi: number): number {
  if (!Number.isFinite(value)) return lo;
  return Math.min(Math.max(value, lo), Math.max(lo, hi));
}

/** Contain-fit: the largest box with the source's aspect that fits inside `max`. */
export function fitDisplayBox(source: SourceDimensions, max: DisplayBox): DisplayBox {
  if (!isPositive(source.width) || !isPositive(source.height) || !isPositive(max.width) || !isPositive(max.height)) {
    return { width: 0, height: 0 };
  }
  const scale = Math.min(max.width / source.width, max.height / source.height);
  return { width: source.width * scale, height: source.height * scale };
}

/** Display pixels per source pixel for an image rendered at `display`. */
export function displayScale(source: SourceDimensions, display: DisplayBox): number {
  if (!isPositive(source.width) || !isPositive(display.width)) return 1;
  return display.width / source.width;
}

/**
 * Display space → source space. Used for both points (relative to the image's
 * top-left) and deltas, because the mapping is a pure scale either way.
 */
export function toSourceSpace(point: ViewPoint, scale: number): ViewPoint {
  if (!isPositive(scale)) return { x: 0, y: 0 };
  return { x: point.x / scale, y: point.y / scale };
}

/**
 * The selection as a display-space square, for absolute positioning. `pan` is
 * the rendered image's own top-left offset within the viewport (#667's zoom —
 * see "Zoom and pan" below); it defaults to the origin so every pre-#667
 * caller, and every unzoomed frame, is unaffected.
 */
export function toDisplayRect(
  selection: IdentitySquareSelection,
  scale: number,
  pan: ViewPoint = { x: 0, y: 0 },
): { left: number; top: number; size: number } {
  const k = isPositive(scale) ? scale : 1;
  return { left: selection.left * k + pan.x, top: selection.top * k + pan.y, size: selection.side * k };
}

/* ------------------------------------------------------------------------ *
 * Zoom and pan (#667)                                                       *
 * ------------------------------------------------------------------------ *
 *
 * The editor's viewport stays a fixed size; zooming magnifies the rendered
 * source beyond its contain-fit baseline and panning slides the magnified
 * image behind the viewport, the same "oversized image, clipped frame"
 * relationship `packages/image-system/src/core/geometry/crop.ts` uses for the avatar
 * upload dialog's crop window — reimplemented narrowly here rather than
 * imported, because that module's frame IS the output crop, while this one's
 * viewport is only ever a VIEW onto a separately-selected square. Zoom and pan
 * never change what a source pixel is: `toSourceSpace` and the selection
 * geometry above are oblivious to both, as long as the caller supplies the
 * zoomed scale and accounts for pan when converting an absolute pointer
 * position (never a delta — pan is a constant translation that cancels out of
 * one).
 */

/** Contain-fit (the #667 editor's un-zoomed baseline) is zoom 1; the owner may
 * magnify up to 4x to frame a small face precisely. Zooming back toward 1
 * reveals the whole portrait again, which is all "zoom out" means here — unlike
 * the avatar dialog, there is nothing useful below the whole-portrait view. */
export const IDENTITY_CROP_MIN_ZOOM = 1;
export const IDENTITY_CROP_MAX_ZOOM = 4;

/** Keep a zoom level inside the editor's allowed range. */
export function clampZoom(zoom: number): number {
  if (!Number.isFinite(zoom)) return IDENTITY_CROP_MIN_ZOOM;
  return Math.min(Math.max(zoom, IDENTITY_CROP_MIN_ZOOM), IDENTITY_CROP_MAX_ZOOM);
}

/** Display pixels per source pixel at a given zoom, built on the contain-fit
 * baseline (`displayScale`). */
export function zoomedDisplayScale(source: SourceDimensions, display: DisplayBox, zoom: number): number {
  return displayScale(source, display) * clampZoom(zoom);
}

/**
 * Clamp the rendered image's top-left offset within the viewport, per axis:
 * while the zoomed image overflows the viewport on that axis it may slide
 * until an edge meets the viewport (never revealing a gap); on an axis where
 * it is still smaller than the viewport (a letterboxed axis, e.g. a very wide
 * source even at max zoom) it may slide within the viewport but never off it.
 * Same two-regime rule as the avatar dialog's `clampOffset`.
 */
export function clampPan(pan: ViewPoint, source: SourceDimensions, display: DisplayBox, zoom: number): ViewPoint {
  const scale = zoomedDisplayScale(source, display, zoom);
  const dispW = source.width * scale;
  const dispH = source.height * scale;
  const clampAxis = (frameLen: number, dispLen: number, value: number): number => {
    const lo = Math.min(0, frameLen - dispLen);
    const hi = Math.max(0, frameLen - dispLen);
    return Math.min(hi, Math.max(lo, value));
  };
  return {
    x: clampAxis(display.width, dispW, pan.x),
    y: clampAxis(display.height, dispH, pan.y),
  };
}

/** The pan that centres the viewport on a source-pixel point — used to keep a
 * fixed point (the viewport centre, or the selection's own centre) stationary
 * while the zoom level changes. */
export function panCentredOn(point: ViewPoint, source: SourceDimensions, display: DisplayBox, zoom: number): ViewPoint {
  const scale = zoomedDisplayScale(source, display, zoom);
  return clampPan({ x: display.width / 2 - point.x * scale, y: display.height / 2 - point.y * scale }, source, display, zoom);
}

/**
 * The minimal pan adjustment that brings the selection fully back into the
 * viewport, or leaves `pan` untouched if it already is (#667).
 *
 * A keyboard nudge or a drag moves the SELECTION, never the pan — so while
 * zoomed in, either can walk the square past the edge of whatever part of the
 * portrait is currently panned into view, with no way back short of zooming
 * back out. This is a "scroll into view" nudge, not a re-centre: it shifts
 * pan by exactly the overflow on each axis that has one, so a square dragged
 * to an edge stays there instead of jumping to the middle on every move.
 *
 * An axis whose selection is already larger than the viewport (an extreme
 * zoom on a large square) is left alone on that axis rather than fought over:
 * there is no pan that fits an oversized square fully in view, and forcing
 * one would make the square's near edge drift unpredictably instead.
 */
export function ensureSelectionVisible(
  selection: IdentitySquareSelection,
  source: SourceDimensions,
  display: DisplayBox,
  zoom: number,
  pan: ViewPoint,
): ViewPoint {
  const scale = zoomedDisplayScale(source, display, zoom);
  const rect = toDisplayRect(selection, scale, pan);
  let x = pan.x;
  let y = pan.y;
  if (rect.size <= display.width) {
    if (rect.left < 0) x += -rect.left;
    else if (rect.left + rect.size > display.width) x -= rect.left + rect.size - display.width;
  }
  if (rect.size <= display.height) {
    if (rect.top < 0) y += -rect.top;
    else if (rect.top + rect.size > display.height) y -= rect.top + rect.size - display.height;
  }
  return clampPan({ x, y }, source, display, zoom);
}

/**
 * The smallest side the editor allows, in source pixels.
 *
 * Normally the MANUAL policy minimum (128, #667) — lower than the automatic
 * floor (256) on purpose: this module is exclusively the owner's hand-framed
 * editor, and a square between the manual and automatic minimums is enlarged
 * on encode rather than refused (`identityManualCropOutputSide`). A source
 * smaller than even the manual minimum cannot satisfy it at all, and the
 * editor floors at what the source has rather than locking the handles: the
 * server still refuses the save with `crop_too_small`, which is a clearer
 * answer than a selection that will not shrink and never explains why.
 */
export function minimumSelectionSide(
  source: SourceDimensions,
  policy: IdentityCropPolicy = IDENTITY_CROP_POLICY_V1,
): number {
  if (!isPositive(source.width) || !isPositive(source.height)) return policy.minimumManualOutputSidePx;
  return Math.min(policy.minimumManualOutputSidePx, Math.floor(Math.min(source.width, source.height)));
}

/** Round to integer source pixels, square, inside the source, at or above the minimum. */
export function clampSelection(
  selection: IdentitySquareSelection,
  source: SourceDimensions,
  policy: IdentityCropPolicy = IDENTITY_CROP_POLICY_V1,
): IdentitySquareSelection {
  if (!isPositive(source.width) || !isPositive(source.height)) return { left: 0, top: 0, side: 0 };
  const minSide = minimumSelectionSide(source, policy);
  const maxSide = Math.floor(Math.min(source.width, source.height));
  const side = clamp(Math.round(selection.side), minSide, maxSide);
  return {
    left: clamp(Math.round(selection.left), 0, Math.floor(source.width) - side),
    top: clamp(Math.round(selection.top), 0, Math.floor(source.height) - side),
    side,
  };
}

/**
 * Where the editor opens when no crop exists yet: the same rectangle the automatic
 * heuristic would have proposed. A user correcting an absent pack starts from the
 * machine's guess rather than an arbitrary centre square, so "adjust" means the
 * same thing whether or not derivation has run.
 */
export function defaultSelection(
  source: SourceDimensions,
  policy: IdentityCropPolicy = IDENTITY_CROP_POLICY_V1,
): IdentitySquareSelection {
  const heuristic = heuristicCropV1(source);
  const seed: IdentitySquareSelection = heuristic
    ? { left: heuristic.left, top: heuristic.top, side: heuristic.width }
    : { left: 0, top: 0, side: minimumSelectionSide(source, policy) };
  return clampSelection(seed, source, policy);
}

/**
 * The stored crop as an editor selection, falling back to the default when there is
 * none. A non-square stored crop (older revision, degraded row) collapses to its
 * shorter side rather than being rejected — the editor's job is to give the user
 * something to correct.
 */
export function selectionFromCrop(
  crop: SourcePixelCrop | null,
  source: SourceDimensions,
  policy: IdentityCropPolicy = IDENTITY_CROP_POLICY_V1,
): IdentitySquareSelection {
  if (!crop || !isPositive(crop.width) || !isPositive(crop.height)) return defaultSelection(source, policy);
  return clampSelection({ left: crop.left, top: crop.top, side: Math.min(crop.width, crop.height) }, source, policy);
}

/** Drag: translate by a source-space delta, staying inside the source. */
export function moveSelection(
  selection: IdentitySquareSelection,
  delta: ViewPoint,
  source: SourceDimensions,
  policy: IdentityCropPolicy = IDENTITY_CROP_POLICY_V1,
): IdentitySquareSelection {
  return clampSelection(
    { left: selection.left + delta.x, top: selection.top + delta.y, side: selection.side },
    source,
    policy,
  );
}

/** The corner a resize pivots around, plus which way that handle grows. */
function resizeAnchor(
  selection: IdentitySquareSelection,
  handle: IdentityCropHandle,
): { x: number; y: number; signX: number; signY: number } {
  switch (handle) {
    case "se":
      return { x: selection.left, y: selection.top, signX: 1, signY: 1 };
    case "sw":
      return { x: selection.left + selection.side, y: selection.top, signX: -1, signY: 1 };
    case "ne":
      return { x: selection.left, y: selection.top + selection.side, signX: 1, signY: -1 };
    case "nw":
      return { x: selection.left + selection.side, y: selection.top + selection.side, signX: -1, signY: -1 };
  }
}

/**
 * Resize from a corner: the opposite corner stays put and the square follows
 * whichever axis the pointer has travelled FURTHEST along.
 *
 * Taking the max (not the pointer's exact x, and not the min) is what keeps the
 * selection under the cursor when the drag goes diagonally off-axis; taking the min
 * would make the square lag behind the pointer on the leading axis. The side is
 * capped by the room between the anchor and the source edge, so a corner drag can
 * never push the square out of the image — the alternative, letting it grow and
 * then sliding it back inside, moves the anchor the user is holding still.
 */
export function resizeSelection(
  selection: IdentitySquareSelection,
  handle: IdentityCropHandle,
  pointer: ViewPoint,
  source: SourceDimensions,
  policy: IdentityCropPolicy = IDENTITY_CROP_POLICY_V1,
): IdentitySquareSelection {
  if (!isPositive(source.width) || !isPositive(source.height)) return clampSelection(selection, source, policy);
  const anchor = resizeAnchor(selection, handle);
  const reach = Math.max(anchor.signX * (pointer.x - anchor.x), anchor.signY * (pointer.y - anchor.y));
  const room = Math.min(
    anchor.signX > 0 ? source.width - anchor.x : anchor.x,
    anchor.signY > 0 ? source.height - anchor.y : anchor.y,
  );
  const minSide = minimumSelectionSide(source, policy);
  const side = clamp(Math.round(reach), minSide, Math.max(minSide, Math.floor(room)));
  return clampSelection(
    {
      left: anchor.signX > 0 ? anchor.x : anchor.x - side,
      top: anchor.signY > 0 ? anchor.y : anchor.y - side,
      side,
    },
    source,
    policy,
  );
}

/**
 * The selection as the normalized rectangle the manual-crop route accepts. The
 * server re-resolves these against the stored source dimensions
 * (`normalizedCropToSourcePixels`), so this is a lossless round trip for an integer
 * selection, not an approximation the server has to trust.
 */
export function selectionToNormalized(selection: IdentitySquareSelection, source: SourceDimensions): NormalizedCrop {
  if (!isPositive(source.width) || !isPositive(source.height)) return { left: 0, top: 0, width: 0, height: 0 };
  return {
    left: clamp(selection.left / source.width, 0, 1),
    top: clamp(selection.top / source.height, 0, 1),
    width: clamp(selection.side / source.width, 0, 1),
    height: clamp(selection.side / source.height, 0, 1),
  };
}

/**
 * How to position the full source image inside a square preview box so the box
 * shows exactly the selection — the same framing the stored crop will have, without
 * waiting for the server to encode it.
 */
export function cropPreviewLayout(
  selection: IdentitySquareSelection,
  source: SourceDimensions,
  previewSide: number,
): { width: number; height: number; left: number; top: number } {
  if (!isPositive(selection.side) || !isPositive(previewSide) || !isPositive(source.width) || !isPositive(source.height)) {
    return { width: 0, height: 0, left: 0, top: 0 };
  }
  const k = previewSide / selection.side;
  return {
    width: source.width * k,
    height: source.height * k,
    left: -selection.left * k,
    top: -selection.top * k,
  };
}
