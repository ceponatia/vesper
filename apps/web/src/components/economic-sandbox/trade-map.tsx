"use client";

import { useEffect, useId, useRef, useState, type KeyboardEvent, type MouseEvent, type PointerEvent } from "react";
import { placeFor, type PlaceId, type Route } from "@vesper/economic-sandbox";
import { Button } from "@/components/ui/button";
import { cx } from "@/components/ui/cx";
import { Dialog } from "@/components/ui/dialog";
import borders from "./borders.json";
import land from "./land.json";
import { boundedView, groupPins, height, maxZoom, project, width, worldView, type MarketPin, type View } from "./map-viewport";

interface TradeMapProps {
  places: readonly MarketPin[];
  flows: readonly Route[];
  selected: PlaceId;
  showLabel: boolean;
  selectionKey: number;
  onSelect: (id: PlaceId) => void;
}

// Natural Earth, public domain. Both layers use the same projected coordinates as the pins.
const coastline = land.join(" ");
const boundaries = borders.join(" ");

// Keep the shorter Pacific crossing by drawing the same arc on both sides of
// the date line. Split at its midpoint for an arrow tangent to the curve.
function route(from: MarketPin, to: MarketPin) {
  const start = project(from);
  const end = project(to);
  const span = end.x - start.x;
  const wrap = Math.abs(span) > width / 2 ? Math.sign(span) * width : 0;
  const dx = span - wrap;
  const dy = end.y - start.y;
  const lift = Math.min(58, Math.hypot(dx, dy) * 0.18);
  const path = `M${start.x} ${start.y} q${dx / 4} ${dy / 4 - lift} ${dx / 2} ${dy / 2 - lift} t${dx / 2} ${dy / 2 + lift}`;
  return { path, wrap };
}

function labelPosition({ x, y }: { x: number; y: number }) {
  return cx(
    y < 0.5 ? "top-[calc(50%+1rem)]" : "bottom-[calc(50%+1rem)]",
    x < 0.35 ? "left-1/2" : x > 0.65 ? "right-1/2" : "left-1/2 -translate-x-1/2",
  );
}

export function TradeMap({ places, flows, selected, showLabel, selectionKey, onSelect }: TradeMapProps) {
  const id = useId();
  const viewportRef = useRef<HTMLDivElement>(null);
  const groupButtonRef = useRef<HTMLButtonElement>(null);
  const drag = useRef<{ pointer: number; x: number; y: number; view: View; moved: boolean } | null>(null);
  const suppressPointerClick = useRef(false);
  const [pixels, setPixels] = useState(720);
  const [camera, setCamera] = useState({ view: worldView, selectionKey });
  const [nearby, setNearby] = useState<MarketPin[] | null>(null);
  const placeById = new Map(places.map((place) => [place.id, place]));
  const active = showLabel ? placeById.get(selected) : undefined;
  // Search, comparison rows, and partner links can change the selected market.
  // Recenter for that selection, then let the user navigate the view.
  const view = camera.selectionKey === selectionKey ? camera.view
    : active ? boundedView(project(active), Math.max(4, camera.view.zoom)) : worldView;
  if (camera.selectionKey !== selectionKey) setCamera({ selectionKey, view });

  const groups = groupPins(places, active, view, pixels);
  const routes = flows.flatMap(({ from, to, tonnes }) => {
    if (!active || (from !== active.id && to !== active.id)) return [];
    const origin = placeById.get(from);
    const destination = placeById.get(to);
    if (!origin || !destination || from === to || tonnes <= 0) return [];
    return [{
      key: `${from}-${to}`,
      description: `${placeFor(from).city} to ${placeFor(to).city}, ${tonnes} tonnes`,
      ...route(origin, destination),
    }];
  });

  useEffect(() => {
    const viewport = viewportRef.current;
    if (!viewport || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(([entry]) => {
      if (entry && entry.contentRect.width > 0) setPixels(entry.contentRect.width);
    });
    observer.observe(viewport);
    return () => observer.disconnect();
  }, []);

  function moveTo(next: View) {
    setCamera({ selectionKey, view: next });
  }

  function zoomBy(factor: number) {
    moveTo(boundedView(view.center, Math.min(maxZoom, Math.max(1, view.zoom * factor))));
  }

  function panWithKeys(event: KeyboardEvent<HTMLDivElement>) {
    if (event.target !== event.currentTarget || view.zoom === 1) return;
    const stepX = width / (4 * view.zoom);
    const stepY = height / (4 * view.zoom);
    const offsets = new Map([
      ["ArrowLeft", { x: -stepX, y: 0 }],
      ["ArrowRight", { x: stepX, y: 0 }],
      ["ArrowUp", { x: 0, y: -stepY }],
      ["ArrowDown", { x: 0, y: stepY }],
    ]);
    const offset = offsets.get(event.key);
    if (!offset) return;
    event.preventDefault();
    moveTo(boundedView({ x: view.center.x + offset.x, y: view.center.y + offset.y }, view.zoom));
  }

  function startPan(event: PointerEvent<HTMLDivElement>) {
    if (event.button !== 0 || !event.isPrimary) return;
    suppressPointerClick.current = false;
    if (view.zoom === 1) return;
    drag.current = { pointer: event.pointerId, x: event.clientX, y: event.clientY, view, moved: false };
  }

  function pan(event: PointerEvent<HTMLDivElement>) {
    const origin = drag.current;
    if (!origin || event.pointerId !== origin.pointer) return;
    const dx = origin.x - event.clientX;
    const dy = origin.y - event.clientY;
    if (!origin.moved) {
      if (Math.hypot(dx, dy) < 5) return;
      // Capture only once a drag is clear. A tap can still activate its pin.
      origin.moved = true;
      suppressPointerClick.current = true;
      event.currentTarget.setPointerCapture(event.pointerId);
    }
    const units = width / (pixels * origin.view.zoom);
    moveTo(boundedView({
      x: origin.view.center.x + dx * units,
      y: origin.view.center.y + dy * units,
    }, origin.view.zoom));
  }

  function endPan(event: PointerEvent<HTMLDivElement>) {
    if (event.pointerId === drag.current?.pointer) drag.current = null;
  }

  function stopDragClick(event: MouseEvent<HTMLDivElement>) {
    if (!suppressPointerClick.current || event.detail === 0) return;
    suppressPointerClick.current = false;
    event.preventDefault();
    event.stopPropagation();
  }

  function closeNearby() {
    setNearby(null);
    groupButtonRef.current?.focus();
  }

  function focusMarket(market: MarketPin) {
    setNearby(null);
    viewportRef.current?.focus({ preventScroll: true });
    onSelect(market.id);
  }

  return (
    <>
      <div className="bg-ink-900">
        <div className="flex flex-wrap items-center gap-1 border-b border-ink-600 px-3 py-2" role="group" aria-label="Map controls">
          <Button size="sm" className="min-w-11" aria-label="Zoom out" onClick={() => zoomBy(0.5)} disabled={view.zoom === 1}>−</Button>
          <span className="min-w-8 text-center text-xs text-paper-300 tabular-nums" aria-live="polite" aria-atomic="true">{view.zoom}×</span>
          <Button size="sm" className="min-w-11" aria-label="Zoom in" onClick={() => zoomBy(2)} disabled={view.zoom === maxZoom}>+</Button>
          <Button size="sm" variant="quiet" onClick={() => moveTo(worldView)} disabled={view.zoom === 1}>World view</Button>
          <p id={`${id}-help`} className="ml-auto text-xs text-paper-300">
            Select a marker to explore. Drag or use arrow keys when zoomed in.
          </p>
        </div>
        <div
          ref={viewportRef}
          aria-label="Trade map"
          aria-describedby={`${id}-help`}
          role="region"
          tabIndex={0}
          onKeyDown={panWithKeys}
          onPointerDown={startPan}
          onPointerMove={pan}
          onPointerUp={endPan}
          onPointerCancel={endPan}
          onPointerLeave={(event) => { if (!drag.current?.moved) endPan(event); }}
          onLostPointerCapture={(event) => { if (event.target === event.currentTarget) endPan(event); }}
          onClickCapture={stopDragClick}
          className={cx(
            "@container relative isolate overflow-hidden focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-accent-300",
            view.zoom === 1 ? "touch-pan-y" : "touch-none cursor-grab select-none active:cursor-grabbing",
          )}
          style={{ aspectRatio: `${width}/${height}` }}
        >
          <svg
            viewBox={`${view.center.x - width / (2 * view.zoom)} ${view.center.y - height / (2 * view.zoom)} ${width / view.zoom} ${height / view.zoom}`}
            className="absolute inset-0 size-full"
            role="img"
            aria-label={routes.length ? routes.map((link) => link.description).join(". ") : "World market locations"}
          >
            <defs>
              <pattern id={`${id}-grid`} width="90" height="90" y="75" patternUnits="userSpaceOnUse">
                <path d="M0 90V0H90" fill="none" stroke="var(--color-paper-300)" strokeOpacity=".19" vectorEffect="non-scaling-stroke" />
              </pattern>
              <pattern id={`${id}-dots`} width={5 / view.zoom} height={5 / view.zoom} patternUnits="userSpaceOnUse">
                <rect width={5 / view.zoom} height={5 / view.zoom} fill="var(--color-ink-600)" />
                <circle cx={2.5 / view.zoom} cy={2.5 / view.zoom} r={0.85 / view.zoom} fill="var(--color-paper-300)" opacity=".25" />
              </pattern>
              <marker id={`${id}-arrow`} viewBox="0 0 10 10" refX="5" refY="5" markerWidth="5" markerHeight="5" orient="auto">
                <path d="M0 0 10 5 0 10 2.5 5Z" fill="var(--color-accent-300)" />
              </marker>
            </defs>
            <rect width={width} height={height} fill={`url(#${id}-grid)`} />
            <path
              d={coastline}
              fill={`url(#${id}-dots)`}
              fillRule="evenodd"
              stroke="var(--color-paper-400)"
              strokeOpacity=".5"
              strokeLinejoin="round"
              vectorEffect="non-scaling-stroke"
            />
            {view.zoom > 1 && <path d={boundaries} fill="none" stroke="var(--color-paper-400)" strokeOpacity=".4" vectorEffect="non-scaling-stroke" />}
            {routes.map(({ key, path, wrap }) => (
              <g key={key} fill="none" stroke="var(--color-accent-300)" strokeWidth={2.5 / view.zoom} markerMid={`url(#${id}-arrow)`}>
                <path d={path} />
                {wrap !== 0 && <path transform={`translate(${wrap})`} d={path} />}
              </g>
            ))}
          </svg>

          {groups.map(({ position, anchor, places: markets }) => {
            const isActive = anchor.id === active?.id;
            const crowded = markets.length > 1;
            const disrupted = markets.some((entry) => entry.disrupted);
            const city = placeFor(anchor.id).city;
            const name = crowded ? `${markets.length} markets near ${city}` : city;
            return (
              <button
                type="button"
                key={anchor.id}
                aria-label={name + (disrupted ? ", disruption" : "")}
                aria-haspopup={crowded ? "dialog" : undefined}
                aria-pressed={crowded ? undefined : isActive}
                onClick={(event) => {
                  if (crowded) {
                    groupButtonRef.current = event.currentTarget;
                    setNearby(markets);
                  } else focusMarket(anchor);
                }}
                className={cx(
                  "group absolute grid size-11 -translate-1/2 cursor-pointer place-items-center rounded-full hover:z-20 focus-visible:z-20",
                  isActive && "z-10",
                )}
                style={{ left: `${100 * position.x}%`, top: `${100 * position.y}%` }}
              >
                {crowded ? (
                  <span className={cx(
                    "grid size-7 place-items-center rounded-full border-2 text-xs leading-none font-medium tabular-nums group-hover:border-paper-100",
                    disrupted ? "border-danger-300 bg-ink-900 text-danger-300"
                      : "border-accent-300/65 bg-ink-900 text-accent-300",
                  )}>{markets.length}</span>
                ) : (
                  <span className={cx(
                    "grid size-6 place-items-center rounded-full border group-hover:border-paper-100",
                    isActive ? "border-accent-300 bg-accent-400/15" : "border-transparent",
                  )}>
                    {disrupted ? (
                      <span className="grid size-4 place-items-center rounded-full bg-danger-300 text-xs font-bold text-ink-950">!</span>
                    ) : (
                      <span className={anchor.supplier
                        ? "size-2.5 rotate-45 bg-accent-300 ring-2 ring-ink-900"
                        : "size-3 rounded-full border-2 border-paper-100 bg-ink-900"} />
                    )}
                  </span>
                )}
                {isActive && (
                  <span className={cx(
                    labelPosition(position),
                    "pointer-events-none absolute w-max max-w-[min(60cqw,14rem)] rounded bg-accent-300 px-1.5 py-0.5 text-center text-xs leading-4 font-medium text-ink-950",
                  )}>{anchor.label}</span>
                )}
              </button>
            );
          })}
        </div>
      </div>
      <Dialog
        open={nearby !== null}
        onClose={closeNearby}
        title="Nearby markets"
        footer={<Button onClick={closeNearby}>Close</Button>}
      >
        <ul className="space-y-1">
          {nearby?.map((market) => {
            const location = placeFor(market.id);
            return (
              <li key={market.id}>
                <Button variant="quiet" className="w-full justify-between text-left" onClick={() => focusMarket(market)}>
                  <span className="min-w-0 truncate text-paper-100">{location.city}</span>
                  <span className="min-w-0 truncate text-xs text-paper-300">{location.region} · {location.country}</span>
                </Button>
              </li>
            );
          })}
        </ul>
      </Dialog>
    </>
  );
}
