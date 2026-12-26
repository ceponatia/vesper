import { useState } from "react";
import { PLACES, type Economy, type PlaceId } from "@vesper/economic-sandbox";
import { Button } from "@/components/ui/button";
import { Dialog } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { dollars, PriceDelta } from "./market-panel";

export type MapScale = "city" | "region" | "country";

function normalize(text: string) {
  return text.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase().replace(/[’‘']/g, "");
}

const directory = PLACES.map((place) => ({
  ...place,
  search: normalize([place.city, place.region, place.country].join(" ")),
}));

const pageSize = 12;

export function MarketFinder({ run, reference, select, scale, close }: {
  run: Economy;
  reference: Economy;
  select: (id: PlaceId) => void;
  scale: MapScale;
  close: () => void;
}) {
  const [query, setQuery] = useState("");
  const [limit, setLimit] = useState(pageSize);
  const term = normalize(query.trim());
  const matches = directory.filter(({ search, id, code }) =>
    search.includes(term) || code.toLowerCase() === term || id === "us-" + term
  ).sort((a, b) => a[scale].localeCompare(b[scale], "en") || a.city.localeCompare(b.city, "en"));

  return (
    <Dialog open title="Find a market" onClose={close}
      footer={<Button onClick={close}>Cancel</Button>}>
      <div className="sticky top-0 z-10 bg-ink-800 pb-2">
        <Input type="search" autoFocus value={query} aria-label="City, region or country"
          placeholder="City, region or country" onChange={(event) => {
            setQuery(event.target.value);
            setLimit(pageSize);
          }} />
        <p className="mt-2 text-xs" role="status">
          {matches.length ? `${matches.length} of ${directory.length} markets · USD per tonne` : "No matches. Try a different city, region or country."}
        </p>
      </div>
      <ul className="divide-y divide-ink-600">
        {matches.slice(0, limit).map(({ id, city, region, country, supplier }) => {
          const price = run.markets[id].price;
          const location = [...new Set([region, country])].filter((name) => name !== city);
          return (
            <li key={id}>
              <button type="button" className="flex w-full cursor-pointer items-center justify-between gap-3 rounded-md px-2 py-2 text-left hover:bg-ink-700"
                onClick={() => select(id)}>
                <span>
                  <span className="block font-medium text-paper-50">{city}</span>
                  <span className="text-xs text-paper-300">{[...location, supplier ? "Exporter" : "Importer"].join(" · ")}</span>
                </span>
                <span className="text-right tabular-nums">
                  <span className="block text-paper-100">{dollars.format(price)}</span>
                  <span className="text-xs"><PriceDelta value={price - reference.markets[id].price} /></span>
                </span>
              </button>
            </li>
          );
        })}
      </ul>
      {matches.length > limit && (
        <Button className="mt-2 w-full" onClick={() => setLimit(limit + pageSize)}>Show more markets</Button>
      )}
    </Dialog>
  );
}
