// Each location represents one market in the sample, never an entire national economy.
export const PLACES = [
  { id: "vancouver", city: "Vancouver", region: "British Columbia", country: "Canada", lat: 49.28, lon: -123.12, supplier: true },
  { id: "rosario", city: "Rosario", region: "Santa Fe", country: "Argentina", lat: -32.95, lon: -60.65, supplier: true },
  { id: "rouen", city: "Rouen", region: "Normandy", country: "France", lat: 49.44, lon: 1.1, supplier: true },
  { id: "alexandria", city: "Alexandria", region: "Alexandria Governorate", country: "Egypt", lat: 31.2, lon: 29.92, supplier: false },
  { id: "recife", city: "Recife", region: "Pernambuco", country: "Brazil", lat: -8.05, lon: -34.88, supplier: false },
  { id: "osaka", city: "Osaka", region: "Kansai", country: "Japan", lat: 34.69, lon: 135.5, supplier: false },
] as const;

export type Place = (typeof PLACES)[number];
export type PlaceId = Place["id"];

export function placeFor(id: PlaceId): Place {
  const place = PLACES.find((entry) => entry.id === id);
  if (!place) throw new Error("Unknown sandbox market");
  return place;
}
