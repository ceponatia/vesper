"use client";

import { useId } from "react";
import { cx } from "@/components/ui/cx";
import type { Route } from "@/lib/economic-sandbox/engine";
import type { PlaceId } from "@/lib/economic-sandbox/places";
import land from "./land.json";

interface MarketPin {
  id: PlaceId;
  lat: number;
  lon: number;
  label: string;
  disrupted: boolean;
  supplier: boolean;
}

interface TradeMapProps {
  places: readonly MarketPin[];
  flows: readonly Route[];
  selected: PlaceId;
  onSelect: (id: PlaceId) => void;
}

// Natural Earth, public domain. Land polygons simplified to 0.72 drawing units,
// rounded to whole coordinates and cropped to the inhabited latitudes.
// https://www.naturalearthdata.com/downloads/110m-physical-vectors/110m-land/
const coastline = land.join(" ");
const width = 1080;
const height = 450;

function project(place: MarketPin) {
  return { x: (place.lon + 180) * 3, y: (85 - place.lat) * 3 };
}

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

// Offset the label away from the nearest market. The pin stays at the exact
// projected location and shares its button with the label, including on touch.
const labels: Record<PlaceId, string> = {
  vancouver: "bottom-[calc(50%+0.85rem)] left-1/2 -translate-x-1/3",
  rouen: "bottom-[calc(50%+0.85rem)] left-1/2 -translate-x-1/2",
  osaka: "bottom-[calc(50%+0.85rem)] left-1/2 -translate-x-2/3",
  alexandria: "top-[calc(50%+0.85rem)] left-1/2 -translate-x-1/4",
  recife: "top-[calc(50%+0.85rem)] left-1/2 -translate-x-1/4",
  rosario: "right-[calc(50%+0.85rem)] top-1/2 -translate-y-1/2",
};

export function TradeMap({ places, flows, selected, onSelect }: TradeMapProps) {
  const id = useId();
  const routes = flows.flatMap(({ from, to, tonnes }) => {
    const origin = places.find((place) => place.id === from);
    const destination = places.find((place) => place.id === to);
    if (!origin || !destination || from === to || tonnes <= 0) return [];
    return [{
      key: `${from}-${to}`,
      active: from === selected || to === selected,
      description: `${origin.label} to ${destination.label}, ${tonnes} tonnes`,
      ...route(origin, destination),
    }];
  });

  return (
    <div className="@container overflow-x-auto bg-ink-900">
      <div className="min-w-[19rem] py-4 @md:py-0">
        <div className="relative" style={{ aspectRatio: `${width}/${height}` }}>
          <svg
            viewBox={`0 0 ${width} ${height}`}
            className="absolute inset-0 size-full overflow-hidden"
            role="img"
            aria-label={routes.length ? routes.map((link) => link.description).join(". ") : "No active trade routes"}
          >
            <defs>
              <pattern id={`${id}-grid`} width="90" height="90" y="75" patternUnits="userSpaceOnUse">
                <path d="M0 90V0H90" fill="none" stroke="var(--color-paper-300)" strokeOpacity=".19" />
              </pattern>
              <pattern id={`${id}-dots`} width="5" height="5" patternUnits="userSpaceOnUse">
                <rect width="5" height="5" fill="var(--color-ink-600)" />
                <circle cx="2.5" cy="2.5" r=".85" fill="var(--color-paper-300)" opacity=".25" />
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
            />
            {routes.map(({ key, path, wrap, active }) => (
              <g
                key={key}
                fill="none"
                stroke="var(--color-accent-300)"
                strokeWidth={active ? 3 : 2}
                opacity={active ? 1 : 0.58}
                markerMid={`url(#${id}-arrow)`}
              >
                <path d={path} />
                {wrap !== 0 && <path transform={`translate(${wrap})`} d={path} />}
              </g>
            ))}
          </svg>

          {places.map((place) => {
            const { x, y } = project(place);
            const active = selected === place.id;
            return (
              <button
                type="button"
                key={place.id}
                aria-pressed={active}
                onClick={() => onSelect(place.id)}
                className="group absolute grid size-11 -translate-1/2 cursor-pointer place-items-center rounded-full hover:z-10 focus-visible:z-10"
                style={{ left: `${100 * x / width}%`, top: `${100 * y / height}%` }}
              >
                <span className={cx(
                  "grid size-6 place-items-center rounded-full border group-hover:border-paper-100",
                  active ? "border-accent-300 bg-accent-400/15" : "border-transparent",
                )}>
                  {place.disrupted ? (
                    <span className="grid size-4 place-items-center rounded-full bg-danger-300 text-xs font-bold text-ink-950">
                      <span aria-hidden="true">!</span><span className="sr-only">Disruption at </span>
                    </span>
                  ) : (
                    <span className={place.supplier
                      ? "size-2.5 rotate-45 bg-accent-300 ring-2 ring-ink-900"
                      : "size-3 rounded-full border-2 border-paper-100 bg-ink-900"} />
                  )}
                </span>
                <span className={cx(
                  labels[place.id],
                  "absolute w-max rounded px-1.5 py-0.5 text-[11px] leading-4 font-medium @md:text-xs @2xl:text-sm",
                  active ? "bg-accent-300 text-ink-950" : "bg-ink-900/95 text-paper-100 group-hover:bg-ink-700",
                )}>
                  {place.label}
                </span>
              </button>
            );
          })}
        </div>
      </div>
    </div>
  );
}
