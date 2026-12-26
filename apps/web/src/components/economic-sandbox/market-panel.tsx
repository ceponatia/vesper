import { useState } from "react";
import { z } from "zod";
import { placeFor, type Economy, type Intervention, type Place, type PlaceId } from "@vesper/economic-sandbox";
import { Button } from "@/components/ui/button";
import { Field } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { Select } from "@/components/ui/select";

export const number = new Intl.NumberFormat("en-US", { maximumFractionDigits: 1 });
export const dollars = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD" });
const difference = new Intl.NumberFormat("en-US", {
  style: "currency", currency: "USD", signDisplay: "exceptZero",
});

export function PriceDelta({ value }: { value: number }) {
  const change = Math.round(value * 100) / 100;
  return (
    <span className={change > 0 ? "text-danger-300" : change < 0 ? "text-ok-400" : "text-paper-400"}>
      {difference.format(change)}
    </span>
  );
}

function EventForm({ place, apply }: { place: Place; apply: (event: Intervention) => void }) {
  const [kind, setKind] = useState<Intervention["kind"]>(place.supplier ? "port" : "mill");
  const [quantity, setQuantity] = useState("30");
  const arrival = kind === "arrival";
  const limit = arrival ? 1_000_000 : 366;
  const amount = z.coerce.number().int().min(1).max(limit).safeParse(quantity);

  return (
    <form className="space-y-3 border-t border-ink-600 pt-4" onSubmit={(event) => {
      event.preventDefault();
      if (!amount.success) return;
      apply(kind === "arrival"
        ? { place: place.id, kind, people: amount.data }
        : { place: place.id, kind, days: amount.data });
    }}>
      <Field label="Intervention">
        {(id) => (
          <Select id={id} value={kind} onChange={(e) => {
            const next = e.target.value;
            if (next !== "arrival" && next !== "port" && next !== "mill") return;
            setKind(next);
            setQuantity(next === "arrival" ? "50000" : "30");
          }}>
            {place.supplier && <option value="port">Close export port</option>}
            <option value="mill">Close local mill</option>
            <option value="arrival">Bring in new residents</option>
          </Select>
        )}
      </Field>
      <Field label={arrival ? "New residents" : "Days closed"}
        hint={arrival ? "New residents stay and increase daily demand." : "A shorter closure won’t reopen a facility early."}
        error={amount.success ? undefined : "Enter a whole number from 1 to " + number.format(limit) + "."}>
        {(id, help) => (
          <Input id={id} type="number" inputMode="numeric" min={1} max={limit}
            value={quantity} onChange={(e) => setQuantity(e.target.value)} {...help} />
        )}
      </Field>
      <Button type="submit" className="w-full" disabled={!amount.success}>Apply in {place.city}</Button>
    </form>
  );
}

export function MarketPanel({ place, run, reference, select, apply }: {
  place: Place;
  run: Economy;
  reference: Economy;
  select: (id: PlaceId) => void;
  apply: (event: Intervention) => void;
}) {
  const market = run.markets[place.id];
  const connections = run.routes.filter((flow) => flow.from === place.id || flow.to === place.id);
  const stats = [
    ["Population", number.format(market.population)],
    ["Wheat reserves", number.format(market.stock) + " t"],
    ["Daily demand", number.format(market.demand) + " t"],
    ["Milling today", number.format(market.fulfilled) + " t"],
  ];
  return (
    <aside aria-label="Selected market" className="min-w-0 space-y-4 rounded-card border border-ink-600 bg-ink-800 p-5">
      <div>
        <p className="text-xs text-paper-300">{place.region} · {place.country}</p>
        <h2 className="prose-display text-2xl text-paper-50">{place.city}</h2>
        <div className="mt-2 flex flex-wrap items-baseline gap-x-2 tabular-nums">
          <strong className="text-xl font-medium text-accent-300">{dollars.format(market.price)}</strong>
          <span className="text-xs text-paper-300">per tonne of wheat</span>
        </div>
        <p className="text-xs text-paper-300">
          <PriceDelta value={market.price - reference.markets[place.id].price} /> vs. baseline
        </p>
      </div>
      <dl className="grid grid-cols-2 gap-3 border-y border-ink-600 py-4">
        {stats.map(([label, value]) => (
          <div key={label}>
            <dt className="text-xs text-paper-300">{label}</dt>
            <dd className="text-sm text-paper-50 tabular-nums">{value}</dd>
          </div>
        ))}
      </dl>
      <div className="text-sm">
        {market.portDays > 0 && <p className="text-danger-300">Port closed · {market.portDays} d left</p>}
        {market.millDays > 0 && <p className="text-danger-300">Mill closed · {market.millDays} d left</p>}
        <p className="mb-1 text-xs font-medium text-paper-300">{place.supplier ? "Exports" : "Imports"} · tonnes per day</p>
        {connections.length === 0 && <p>No active shipments</p>}
        <div key={place.id} className="max-h-44 overflow-y-auto">
          {connections.map(({ from, to, tonnes }) => {
            const partner = placeFor(from === place.id ? to : from);
            return (
              <button key={partner.id} className="touch-target flex w-full cursor-pointer justify-between gap-2 py-1 text-accent-300 hover:underline"
                onClick={() => select(partner.id)}>
                <span>{place.supplier ? "To" : "From"} {partner.city}</span>
                <span className="tabular-nums">{number.format(tonnes)} t</span>
              </button>
            );
          })}
        </div>
        <p className="mt-2 text-xs leading-relaxed text-paper-300">
          {market.supplyPressure === null ? "No export port is available."
            : "Orders use " + number.format(market.supplyPressure * 100) + "% of the supplier’s daily harvest."}
          {market.supplyPressure !== null && market.supplyPressure > 1 && " Buyers share the shortfall."}
        </p>
      </div>
      <EventForm key={place.id} place={place} apply={apply} />
    </aside>
  );
}
