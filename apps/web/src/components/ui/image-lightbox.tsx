"use client";

import { useEffect, useRef, useState, useSyncExternalStore, type ReactNode, type SyntheticEvent, type TouchEvent } from "react";
import { createPortal } from "react-dom";
import { Button } from "./button";
import { imageAdvisoriesApi, imageUrl, type ClientRenderAdvisory, type ImageRecord } from "@/lib/client/api";
import { renderAdvisoryCodeCopy, renderAdvisoryOfferCopy } from "@/components/images/advisory-copy";
import {
  renderAdvisoryCodes,
  renderAdvisoryOffers,
  type RenderAdvisoryCode,
  type RenderAdvisoryOffer,
} from "@vesper/image-system";
import { useIsAdmin } from "@/components/hooks/use-is-admin";
import type { MediaPreviewKind } from "@/lib/media-preview";
import { cx } from "./cx";
import { useFocusTrap } from "./use-focus-trap";
import {
  advisoryReviewKey,
  appendRetryParam,
  lightboxFailureMessage,
  lightboxStateForView,
  lightboxSwipeDirection,
  updateLightboxImageStatus,
  type LightboxImageStatus,
  type LightboxView,
} from "./image-lightbox-state";
import { useToast } from "./toast";

export interface ImageLightboxProps {
  /** Image to enlarge, or null to render nothing. */
  imageId: string | null;
  /** Reference review can stay open while a slot is pending or missing. */
  open?: boolean;
  /** Optional attempt/slot identity when multiple views can share an image id. */
  viewKey?: string;
  comparisonImageId?: string | null;
  controls?: ReactNode | ((state: { imageStatus: LightboxImageStatus }) => ReactNode);
  emptyMessage?: string;
  onPrevious?: () => void;
  onNext?: () => void;
  /** An ordered image collection opts into the shared controls and swipe gestures. */
  collectionPosition?: { index: number; total: number | null; loading?: boolean };
  onImageStatusChange?: (status: LightboxImageStatus) => void;
  alt: string;
  onClose: () => void;
  /** Optional caption under the image (e.g. a short label). */
  caption?: string | null;
  /**
   * The full generation prompt for this image. Shown in a side panel for
   * troubleshooting — **admin/dev only** (gated by useIsAdmin) and **desktop
   * only** (hidden below the md breakpoint so it never crowds the image on a
   * phone). Normal users never see it. Pass it freely; the gates decide whether
   * it renders.
   */
  prompt?: string | null;
  /**
   * The image row's own `meta`, for the same admin-only panel the prompt renders
   * in: the resolved shot, the staged arrangement, and which reference view
   * anchored which person.
   *
   * A picture is the only place these decisions are visible, and reading them
   * back off a render is guesswork — a graded back-view scene and a graded
   * front-anchored one look alike until something says which was which. Pass it
   * freely; the same gates decide whether it renders.
   */
  meta?: ImageRecord["meta"] | null;
  /**
   * Explicit media source, preferred by `LightboxImage` over resolving
   * `imageUrl(imageId)` — for a caller that already has a URL rather than an
   * `images` table row (Admin Files' inline preview route, #595). `imageId`
   * still gates the admin-only panels above; pass `imageId: null` alongside
   * `src` when there isn't one, and pass `open` explicitly, since `visible`
   * can no longer fall back to `Boolean(imageId)`.
   */
  src?: string;
  /** Which element plays `src`/`imageId`: `<img>` (default), `<video controls>`, or `<audio controls>`. */
  media?: MediaPreviewKind;
}

function viewportScale(): number {
  return typeof window === "undefined" ? 1 : (window.visualViewport?.scale ?? 1);
}

function subscribeViewportZoom(onChange: () => void): () => void {
  const viewport = window.visualViewport;
  viewport?.addEventListener("resize", onChange);
  return () => viewport?.removeEventListener("resize", onChange);
}

const neverSubscribe = () => () => {};
const isViewportZoomed = () => viewportScale() > 1.01;
const notZoomed = () => false;

/**
 * Full-screen image viewer: darkened backdrop, image scaled to fit the
 * viewport. Escape/backdrop close and Tab stays inside via the shared
 * `useFocusTrap` (same idiom as Dialog — the hand-rolled Escape handler let Tab
 * escape to the page behind the overlay, codebase-review A10). For admin users a
 * side panel beside the image carries the generation `prompt` and the row's shot
 * provenance — the resolved camera, the staging, and each reference view the
 * render sent (dev troubleshooting; docs/ui/conventions.md §Image lightbox).
 */
export function ImageLightbox({ imageId, open, viewKey, alt, onClose, caption, prompt, meta, comparisonImageId, controls, emptyMessage, onPrevious, onNext, src, media, collectionPosition, onImageStatusChange }: ImageLightboxProps) {
  const panelRef = useRef<HTMLDivElement>(null);
  const swipe = useRef<{ key: string; identifier: number; x: number; y: number } | null>(null);
  const isAdmin = useIsAdmin();
  const toast = useToast();
  // Optimistic overlay for THIS session's own Agree/Disagree clicks — the
  // component has no way to ask its caller to refetch `meta`, so a submitted
  // review shows immediately here and reconciles with the stored one (which
  // wins on the next real load) rather than waiting on a round trip nobody
  // triggers. Keyed by `advisoryReviewKey(imageId, code)`, not code alone: a
  // caller (the Gallery) commonly keeps one instance of this component
  // mounted across several images, so a bare-code key let one image's
  // verdict or in-flight submit read as another image's.
  const [reviewOverrides, setReviewOverrides] = useState<Record<string, { verdict: "agree" | "disagree" }>>({});
  const [submittingCode, setSubmittingCode] = useState<string | null>(null);
  const visible = open ?? Boolean(imageId);
  const isImageCollection = visible && collectionPosition !== undefined && (media === undefined || media === "image");
  const zoomed = useSyncExternalStore(isImageCollection ? subscribeViewportZoom : neverSubscribe, isViewportZoomed, notZoomed);
  const view: LightboxView = { viewKey, imageId, comparisonImageId, visible };
  const [viewState, setViewState] = useState(() => lightboxStateForView(null, view));
  const currentState = lightboxStateForView(viewState, view);
  if (currentState !== viewState) setViewState(currentState);
  const { showComparison, imageStatus } = currentState;
  useEffect(() => {
    if (!visible) return;
    const trigger = document.activeElement;
    return () => { if (trigger instanceof HTMLElement && trigger.isConnected) trigger.focus(); };
  }, [visible]);
  useFocusTrap(visible, onClose, panelRef);

  if (!visible || typeof document === "undefined") return null;

  // Collection entries can become unavailable after listing. Until the protected
  // file has loaded, do not expose cached captions, prompt, or provenance.
  const mediaConfirmed = onImageStatusChange === undefined || imageStatus === "loaded";
  const promptText = mediaConfirmed ? (prompt?.trim() ?? "") : "";
  const provenance = mediaConfirmed ? provenanceLines(meta) : [];
  const showPrompt = isAdmin && (promptText.length > 0 || provenance.length > 0);
  // Gated on the same `isAdmin` signal as the provenance panel, at any
  // width (docs/ui/conventions.md §Image lightbox) — a DIFFERENT region from
  // that panel (it is not inside `showPrompt`/the desktop-only aside), but
  // the same audience. The PATCH route stays per-user-owned regardless: only
  // the image's actual owner can record a verdict, admin display or not.
  const advisories = isAdmin && mediaConfirmed ? (meta?.advisories ?? []) : [];
  // Only a code this deployment's copy switch recognizes is safe to render —
  // an entry the client schema let through with an unrecognized `code` (the
  // loose parse no longer restricts it to the known enum) falls back to
  // showing nothing rather than an unsafe cast into the exhaustive switch.
  const knownAdvisories = advisories.filter((advisory) =>
    (renderAdvisoryCodes as readonly string[]).includes(advisory.code),
  );

  async function submitAdvisoryReview(advisory: ClientRenderAdvisory, verdict: "agree" | "disagree") {
    if (!imageId) return;
    const key = advisoryReviewKey(imageId, advisory.code);
    setSubmittingCode(key);
    const result = await imageAdvisoriesApi.review(imageId, { code: advisory.code, verdict });
    setSubmittingCode(null);
    if (result.ok) {
      setReviewOverrides((previous) => ({ ...previous, [key]: { verdict } }));
    } else {
      toast.push({ title: "Could not record your review", description: result.error.message, tone: "error" });
    }
  }

  const canSwipe = isImageCollection && !zoomed;
  const swipeKey = JSON.stringify([viewKey, imageId]);

  function startSwipe(event: TouchEvent<HTMLDivElement>) {
    const touch = event.touches.length === 1 ? event.touches.item(0) : null;
    swipe.current = canSwipe && viewportScale() <= 1.01 && touch !== null && event.target instanceof HTMLImageElement
      ? { key: swipeKey, identifier: touch.identifier, x: touch.clientX, y: touch.clientY }
      : null;
  }

  function endSwipe(event: TouchEvent<HTMLDivElement>) {
    const start = swipe.current;
    swipe.current = null;
    const touch = event.changedTouches.length === 1 ? event.changedTouches.item(0) : null;
    if (!start || start.key !== swipeKey || !touch || touch.identifier !== start.identifier || event.touches.length !== 0) return;
    const direction = lightboxSwipeDirection(start, { x: touch.clientX, y: touch.clientY }, viewportScale());
    if (direction === -1) onPrevious?.();
    if (direction === 1) onNext?.();
  }

  return createPortal(
    <div
      ref={panelRef}
      role="dialog"
      aria-modal="true"
      aria-label={alt}
      tabIndex={-1}
      className="fixed inset-0 z-50 flex flex-col bg-ink-950/95 pt-12 text-paper-100 backdrop-blur-[2px]"
      onKeyDown={(event) => {
        if (event.defaultPrevented || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
        if (event.target instanceof HTMLElement && (event.target.isContentEditable || ["INPUT", "TEXTAREA", "SELECT", "VIDEO", "AUDIO"].includes(event.target.tagName))) return;
        if (event.key === "ArrowLeft" && onPrevious) { event.preventDefault(); onPrevious(); }
        if (event.key === "ArrowRight" && onNext) { event.preventDefault(); onNext(); }
      }}
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <button
        type="button"
        onClick={onClose}
        aria-label="Close image"
        className="touch-target absolute top-2 right-3 z-10 cursor-pointer rounded-md px-3 py-2 text-2xl leading-none text-paper-400 hover:text-paper-50"
      >
        ×
      </button>
      {comparisonImageId ? (
        <div className="mb-2 flex justify-center md:hidden">
          <Button size="sm" variant="ghost" aria-pressed={showComparison} onClick={() => setViewState((value) => ({ ...value, showComparison: !value.showComparison }))}>
            {showComparison ? "Show reference view" : "Compare accepted portrait"}
          </Button>
        </div>
      ) : null}
      <div className="flex min-h-0 flex-1 items-stretch justify-center gap-4 overflow-auto px-3 pb-3 md:px-6" onMouseDown={(event) => { if (event.target === event.currentTarget) onClose(); }}>
        <div
          className={cx("flex min-h-0 min-w-0 flex-1 flex-col items-center justify-center gap-2", comparisonImageId && showComparison ? "hidden md:flex" : "", canSwipe && "touch-[pan-y_pinch-zoom]")}
          onMouseDown={(event) => { if (event.target === event.currentTarget) onClose(); }}
          onTouchStart={canSwipe ? startSwipe : undefined}
          onTouchMove={canSwipe ? (event) => { if (event.touches.length !== 1 || viewportScale() > 1.01) swipe.current = null; } : undefined}
          onTouchEnd={canSwipe ? endSwipe : undefined}
          onTouchCancel={canSwipe ? () => { swipe.current = null; } : undefined}
        >
          <LightboxImage key={JSON.stringify([viewKey, imageId, comparisonImageId])} imageId={imageId} src={src} media={media} alt={alt} emptyMessage={emptyMessage}
            onStatusChange={(status) => {
              setViewState((previous) => updateLightboxImageStatus(previous, view, status));
              onImageStatusChange?.(status);
            }} />
          {mediaConfirmed && caption ? <p className="shrink-0 text-center text-sm text-paper-300">{caption}</p> : null}
          {knownAdvisories.length > 0 ? (
            <div className="flex w-full max-w-md shrink-0 flex-col gap-2">
              {knownAdvisories.map((advisory) => {
                const code = advisory.code as RenderAdvisoryCode;
                // Composite key (#249 Codex round finding A): this component
                // instance commonly outlives one image (the Gallery keeps it
                // mounted across opens/closes), so a bare `code` key let one
                // image's verdict or in-flight submit leak onto a different
                // image carrying the same code.
                const review = reviewOverrides[advisoryReviewKey(imageId, code)] ?? advisory.review;
                const knownOffers = advisory.offers.filter((offer): offer is RenderAdvisoryOffer =>
                  (renderAdvisoryOffers as readonly string[]).includes(offer),
                );
                const offersText = knownOffers.map(renderAdvisoryOfferCopy).join(" or ");
                // Disabled while ANY advisory on this image is submitting, not
                // only a matching one (#249 Codex round finding B): closes the
                // window for two concurrent reviews on the same image racing
                // the read-merge-write on the server.
                const disabled = submittingCode !== null;
                return (
                  <div key={code} className="rounded-card border border-ink-700 bg-ink-900/70 px-3 py-2 text-left text-xs text-paper-300">
                    <p>{renderAdvisoryCodeCopy(code)}</p>
                    {offersText ? <p className="mt-1 text-paper-500">{`You could ${offersText}.`}</p> : null}
                    {review ? (
                      <p className="mt-2 text-paper-500">{`You ${review.verdict === "agree" ? "agreed" : "disagreed"} with this.`}</p>
                    ) : (
                      <div className="mt-2 flex gap-2">
                        <Button
                          size="sm"
                          variant="ghost"
                          disabled={disabled}
                          onClick={() => void submitAdvisoryReview(advisory, "agree")}
                        >
                          Agree
                        </Button>
                        <Button
                          size="sm"
                          variant="ghost"
                          disabled={disabled}
                          onClick={() => void submitAdvisoryReview(advisory, "disagree")}
                        >
                          Disagree
                        </Button>
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          ) : null}
        </div>
        {comparisonImageId ? (
          <div className={cx("min-h-0 min-w-0 flex-1 flex-col items-center justify-center gap-2", showComparison ? "flex" : "hidden md:flex")} onMouseDown={(event) => { if (event.target === event.currentTarget) onClose(); }}>
            <LightboxImage key={comparisonImageId} imageId={comparisonImageId} alt="Accepted portrait" />
            <p className="shrink-0 text-center text-sm text-paper-300">Accepted portrait</p>
          </div>
        ) : null}
      {showPrompt ? (
        // Desktop only: hidden below md so the prompt panel never crowds the
        // image on a phone (docs/ui/mobile.md uses the same md breakpoint).
        <aside className="hidden max-h-[85vh] w-80 shrink-0 flex-col gap-2 self-stretch overflow-y-auto rounded-card border border-ink-600 bg-ink-900/90 p-4 md:flex">
          {promptText ? (
            <>
              <h3 className="text-xs font-medium tracking-wide text-paper-400 uppercase">
                Generation prompt
                <span className="ml-1.5 text-[10px] text-paper-600 normal-case">dev only</span>
              </h3>
              <p className="text-xs leading-relaxed break-words whitespace-pre-wrap text-paper-300">{promptText}</p>
            </>
          ) : null}
          {provenance.length > 0 ? (
            <div className={cx("flex flex-col gap-1", promptText ? "border-t border-ink-700 pt-2" : "")}>
              <h3 className="text-xs font-medium tracking-wide text-paper-400 uppercase">
                Provenance
                <span className="ml-1.5 text-[10px] text-paper-600 normal-case">dev only</span>
              </h3>
              {provenance.map((line, index) => (
                // Two people can take the same angle in the same wardrobe, so the
                // line alone is not a key.
                <p key={`${String(index)}-${line}`} className="text-xs leading-relaxed break-words text-paper-400">
                  {line}
                </p>
              ))}
            </div>
          ) : null}
        </aside>
      ) : null}
      </div>
      {collectionPosition ? (
        <nav aria-label="Image navigation" className="flex shrink-0 items-center justify-center gap-3 border-t border-ink-700 px-3 pt-2 pb-[max(0.5rem,env(safe-area-inset-bottom))]">
          <Button size="sm" variant="ghost" aria-keyshortcuts="ArrowLeft" aria-disabled={!onPrevious}
            className="aria-disabled:opacity-40" onClick={onPrevious}>← Previous</Button>
          <span role="status" aria-live="polite" className="min-w-16 text-center text-sm tabular-nums text-paper-300">
            {collectionPosition.loading ? "Loading more…" : collectionPosition.total === null
              ? String(collectionPosition.index)
              : `${String(collectionPosition.index)} of ${String(collectionPosition.total)}`}
          </span>
          <Button size="sm" variant="ghost" aria-keyshortcuts="ArrowRight" aria-disabled={!onNext}
            className="aria-disabled:opacity-40" onClick={onNext}>Next →</Button>
        </nav>
      ) : null}
      {controls ? <div className="max-h-[45dvh] shrink-0 overflow-y-auto border-t border-ink-600 bg-ink-900 px-3 pt-3 pb-[max(0.75rem,env(safe-area-inset-bottom))] md:px-6">{typeof controls === "function" ? controls({ imageStatus }) : controls}</div> : null}
    </div>, document.body,
  );
}

function LightboxImage({
  imageId,
  src,
  media = "image",
  alt,
  emptyMessage,
  onStatusChange,
}: {
  imageId: string | null;
  src?: string;
  media?: MediaPreviewKind;
  alt: string;
  emptyMessage?: string;
  onStatusChange?: (status: LightboxImageStatus) => void;
}) {
  const elementRef = useRef<HTMLImageElement | HTMLVideoElement | HTMLAudioElement | null>(null);
  const [failed, setFailed] = useState(false);
  const [loaded, setLoaded] = useState(false);
  const [retry, setRetry] = useState(0);
  const resolvedSrc = src ?? (imageId ? imageUrl(imageId) : null);
  if (resolvedSrc === null) return <p className="p-6 text-center text-paper-400">{emptyMessage ?? "No image is available."}</p>;
  if (failed) {
    return (
      <div className="flex flex-col items-center gap-2 p-4" role="status">
        <p>{lightboxFailureMessage(media)}</p>
        <Button size="sm" onClick={() => { setFailed(false); setLoaded(false); setRetry((value) => value + 1); onStatusChange?.("loading"); }}>
          Retry {media}
        </Button>
      </div>
    );
  }
  const playableSrc = appendRetryParam(resolvedSrc, retry);
  const attachRef = (element: HTMLImageElement | HTMLVideoElement | HTMLAudioElement | null) => {
    elementRef.current = element;
  };
  const handleLoaded = (event: SyntheticEvent<HTMLImageElement | HTMLVideoElement | HTMLAudioElement>) => {
    if (elementRef.current !== event.currentTarget || !event.currentTarget.isConnected) return;
    setLoaded(true);
    onStatusChange?.("loaded");
  };
  const handleError = (event: SyntheticEvent<HTMLImageElement | HTMLVideoElement | HTMLAudioElement>) => {
    if (elementRef.current !== event.currentTarget || !event.currentTarget.isConnected) return;
    setFailed(true);
    setLoaded(false);
    onStatusChange?.("failed");
  };
  return (
    <>
      {!loaded ? <p role="status" className="text-sm text-paper-400">Loading {media}…</p> : null}
      {media === "video" ? (
        <video
          key={retry}
          ref={attachRef}
          src={playableSrc}
          controls
          aria-label={alt}
          onLoadedData={handleLoaded}
          onError={handleError}
          className="min-h-0 max-h-full max-w-full rounded-card border border-ink-600 object-contain shadow-lift"
        />
      ) : media === "audio" ? (
        <audio
          key={retry}
          ref={attachRef}
          src={playableSrc}
          controls
          aria-label={alt}
          // Metadata, not `loadeddata`: an audio element under `preload="metadata"`
          // — Firefox's default and common in Safari — stops at HAVE_METADATA
          // until playback starts, so `loadeddata` never fired and the loading
          // line sat on top of a perfectly usable player. Video keeps
          // `loadeddata`, where the first decoded frame is the real readiness.
          onLoadedMetadata={handleLoaded}
          onError={handleError}
          className="w-full max-w-md"
        />
      ) : (
        // eslint-disable-next-line @next/next/no-img-element -- local asset route; review preserves the entire image
        <img
          key={retry}
          ref={attachRef}
          src={playableSrc}
          alt={alt}
          onLoad={handleLoaded}
          onError={handleError}
          className="min-h-0 max-h-full max-w-full rounded-card border border-ink-600 object-contain shadow-lift"
        />
      )}
    </>
  );
}

/**
 * The shot facts a scene row records, as one line each.
 *
 * Ids verbatim — the registries own the phrasing, and a second wording here
 * would be a display that disagrees with the prompt on the same panel. A row
 * with none of them (every non-scene image) produces no lines and no section.
 */
function provenanceLines(meta: ImageRecord["meta"] | null | undefined): string[] {
  if (!meta) return [];
  const lines: string[] = [];
  const camera = meta.camera;
  if (camera) {
    const shot = [camera.orientation, camera.distance, camera.height].filter(Boolean).join(" · ");
    if (shot) lines.push(`Camera: ${shot}`);
  }
  if (meta.staging) lines.push(`Staging: ${meta.staging}`);
  for (const view of meta.referenceViews ?? []) {
    const parts = [view.angle, view.wardrobe, view.substitutedAnchor ? "replaced anchor" : "extra reference"];
    lines.push(`View: ${parts.filter(Boolean).join(" · ")}`);
  }
  const cropLine = renderCropLine(meta.render);
  if (cropLine) lines.push(cropLine);
  return lines;
}

/**
 * "Cropped to 3:4, top-anchored" from `meta.render.shape.crop`, when the row
 * carries one. `meta.render` is a loose `Record<string, unknown>` — a newer
 * deploy's shape must degrade to "no crop line" here, never to a thrown render.
 */
function renderCropLine(render: Record<string, unknown> | undefined): string | null {
  const shape = render && typeof render === "object" ? (render as Record<string, unknown>).shape : undefined;
  const crop = shape && typeof shape === "object" ? (shape as Record<string, unknown>).crop : undefined;
  if (!crop || typeof crop !== "object") return null;
  const { targetRatio, placement } = crop as Record<string, unknown>;
  if (typeof placement !== "string") return null;
  const anchor = placement === "focal" ? "focal crop" : placement === "top" ? "top-anchored" : "centered";
  const ratio = typeof targetRatio === "number" ? `${ratioLabel(targetRatio)}, ` : "";
  return `Cropped to ${ratio}${anchor}`;
}

/** `0.75` as `"3:4"` for the three ratios this app actually asks for; otherwise a plain decimal. */
function ratioLabel(ratio: number): string {
  if (Math.abs(ratio - 0.75) < 0.001) return "3:4";
  if (Math.abs(ratio - 1.5) < 0.001) return "3:2";
  if (Math.abs(ratio - 1) < 0.001) return "1:1";
  return ratio.toFixed(2);
}
