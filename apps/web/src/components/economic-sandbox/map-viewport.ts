import type { PlaceId } from "@vesper/economic-sandbox";

interface Point {
  x: number;
  y: number;
}

export interface MarketPin {
  id: PlaceId;
  lat: number;
  lon: number;
  label: string;
  disrupted: boolean;
  supplier: boolean;
}

export interface View {
  center: Point;
  zoom: number;
}

interface PinGroup {
  position: Point;
  anchor: MarketPin;
  places: MarketPin[];
}

export const width = 1080;
export const height = 450;
export const maxZoom = 32;
export const worldView: View = { center: { x: width / 2, y: height / 2 }, zoom: 1 };

export function project(place: MarketPin): Point {
  return { x: (place.lon + 180) * 3, y: (85 - place.lat) * 3 };
}

export function boundedView(center: Point, zoom: number): View {
  const insetX = width / (2 * zoom);
  const insetY = height / (2 * zoom);
  return {
    center: {
      x: Math.min(width - insetX, Math.max(insetX, center.x)),
      y: Math.min(height - insetY, Math.max(insetY, center.y)),
    },
    zoom,
  };
}

export function groupPins(places: readonly MarketPin[], selected: MarketPin | undefined, view: View, pixels: number) {
  const viewWidth = width / view.zoom;
  const viewHeight = height / view.zoom;
  const groups: PinGroup[] = [];
  // A group is anchored to an actual market. Put the selected market first
  // so its label and routes meet at its own exact coordinates.
  const ordered = selected ? [selected, ...places.filter((place) => place.id !== selected.id)] : places;
  for (const place of ordered) {
    const { x, y } = project(place);
    const position = {
      x: 0.5 + (x - view.center.x) / viewWidth,
      y: 0.5 + (y - view.center.y) / viewHeight,
    };
    if (position.x < 0 || position.x > 1 || position.y < 0 || position.y > 1) continue;
    // Pin targets are 44px across. Group neighbors before their targets overlap.
    const nearby = groups.find((group) => Math.hypot(
      (position.x - group.position.x) * pixels,
      (position.y - group.position.y) * pixels * height / width,
    ) < 46);
    if (nearby) nearby.places.push(place);
    else groups.push({ position, anchor: place, places: [place] });
  }
  return groups;
}
