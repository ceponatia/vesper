"use client";

import { useReducer, useRef, useState } from "react";
import {
  createSandbox,
  PLACES,
  placeFor,
  runCommand,
  type Economy,
  type Intervention,
  type PlaceId,
} from "@vesper/economic-sandbox";
import { useSession } from "@/components/auth/auth-client";
import { PageContainer } from "@/components/shell/app-shell";
import { Button } from "@/components/ui/button";
import { ConfirmDialog } from "@/components/ui/confirm-dialog";
import { Disclosure } from "@/components/ui/disclosure";
import { Input } from "@/components/ui/input";
import { Select } from "@/components/ui/select";
import { SkeletonText } from "@/components/ui/skeleton";
import { dollars, MarketPanel, number, PriceDelta } from "./market-panel";
import { MarketFinder, type MapScale } from "./market-finder";
import { TradeMap } from "./trade-map";

const calendar = new Intl.DateTimeFormat("en-GB", {
  timeZone: "UTC", day: "numeric", month: "short", year: "numeric",
});

function date(day: number) {
  return calendar.format(Date.UTC(2026, 0, 1 + day));
}

function Clock({ day, step }: { day: number; step: (days: number) => void }) {
  const [interval, setIntervalChoice] = useState("7");
  const [custom, setCustom] = useState("14");
  const days = Number(interval === "custom" ? custom : interval);
  const valid = Number.isInteger(days) && days >= 1 && days <= 366;
  return (
    <div className="flex flex-wrap items-center gap-2">
      <div aria-live="polite" className="mr-2 text-sm tabular-nums">
        <span className="block text-xs text-paper-400">Day {day}</span>
        <span className="font-medium text-paper-100">{date(day)}</span>
      </div>
      <div className="w-28">
        <Select value={interval} aria-label="Time per turn" onChange={(e) => setIntervalChoice(e.target.value)}>
          <option value="1">1 day</option>
          <option value="7">1 week</option>
          <option value="30">30 days</option>
          <option value="365">365 days</option>
          <option value="custom">Custom</option>
        </Select>
      </div>
      {interval === "custom" && (
        <div className="w-24">
          <Input type="number" min={1} max={366} aria-label="Custom days" aria-invalid={!valid}
            value={custom} onChange={(e) => setCustom(e.target.value)} />
        </div>
      )}
      <Button variant="primary" onClick={() => step(days)} disabled={!valid}>
        Advance <span aria-hidden="true">→</span>
      </Button>
      {!valid && <p role="alert" className="w-full text-xs text-danger-300">Choose 1–366 whole days.</p>}
    </div>
  );
}

function MarketComparison({ run, reference, selected, select, browse }: {
  browse: () => void;
  run: Economy;
  reference: Economy;
  selected: PlaceId;
  select: (id: PlaceId) => void;
}) {
  const movement = (id: PlaceId) => Math.abs(run.markets[id].price - reference.markets[id].price);
  const others = PLACES.filter(({ id }) => id !== selected)
    .sort((a, b) => movement(b.id) - movement(a.id))
    .slice(0, 7);
  return (
    <section aria-label="Market comparison" className="min-w-0 rounded-card border border-ink-600 bg-ink-800">
      <div className="p-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h2 className="prose-display text-xl">Wheat markets</h2>
          <Button size="sm" onClick={browse}>All {PLACES.length} markets</Button>
        </div>
        <p className="mt-1 text-xs text-paper-300">Selected market first, then the largest changes from baseline in USD per tonne.</p>
      </div>
      <div className="overflow-x-auto">
        <table className="w-full whitespace-nowrap text-right text-sm tabular-nums">
          <thead className="bg-ink-850 text-xs text-paper-300">
            <tr>
              {["Market", "Baseline", "Run", "Change", "Reserves"].map((label) => (
                <th key={label} scope="col" className="px-3 py-2 font-medium first:pl-4 first:text-left">{label}</th>
              ))}
            </tr>
          </thead>
          <tbody>
            {[placeFor(selected), ...others].map(({ id, city }) => {
              const market = run.markets[id];
              const original = reference.markets[id];
              return (
                <tr key={id} className={selected === id ? "bg-accent-500/10" : "border-t border-ink-600/60"}>
                  <th scope="row" className="pl-4 text-left font-medium">
                    <button onClick={() => select(id)} aria-pressed={selected === id}
                      className="touch-target cursor-pointer py-2 text-accent-300 hover:underline">{city}</button>
                  </th>
                  <td className="px-3 text-paper-300">{dollars.format(original.price)}</td>
                  <td className="px-3 text-paper-50">{dollars.format(market.price)}</td>
                  <td className="px-3"><PriceDelta value={market.price - original.price} /></td>
                  <td className="px-3">{number.format(market.stock / market.demand)} d</td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    </section>
  );
}

function Experiment() {
  const [{ run, reference, checkpoint }, dispatch] = useReducer(runCommand, undefined, createSandbox);
  const [selection, setSelection] = useState<{ id: PlaceId | null; key: number }>({ id: null, key: 0 });
  const selected = selection.id ?? "rouen";
  const [scale, setScale] = useState<MapScale>("city");
  const [finderOpen, setFinderOpen] = useState(false);
  const opener = useRef<HTMLElement | null>(null);
  const [confirm, setConfirm] = useState<"reset" | "restore" | null>(null);
  const [notice, setNotice] = useState("");
  const place = placeFor(selected);
  const latest = run.log[0];

  function browse() {
    opener.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    setFinderOpen(true);
  }

  function closeFinder() {
    setFinderOpen(false);
    opener.current?.focus();
  }

  function select(id: PlaceId) {
    if (finderOpen) closeFinder();
    setSelection((previous) => ({ id, key: previous.key + 1 }));
  }

  function apply(event: Intervention) {
    dispatch({ type: "intervene", event });
    setNotice("Applied in " + place.city + ". Quotes updated. Advance time to settle deliveries.");
  }

  function step(days: number) {
    dispatch({ type: "advance", days });
    setNotice("");
  }

  function rewind() {
    const reset = confirm === "reset";
    dispatch({ type: reset ? "reset" : "restore" });
    if (reset) setSelection((previous) => ({ id: null, key: previous.key + 1 }));
    setNotice(reset ? "Experiment reset." : "Restored the checkpoint.");
    setConfirm(null);
  }

  const places = PLACES.map((entry) => {
    const market = run.markets[entry.id];
    return {
      ...entry, label: entry[scale],
      disrupted: market.portDays > 0 || market.millDays > 0 || market.fulfilled < market.demand,
    };
  });

  return (
    <div className="space-y-5">
      <header className="flex flex-wrap items-center justify-between gap-4">
        <div>
          <p className="text-xs font-medium tracking-widest text-accent-300 uppercase">Modern Earth · Wheat trade</p>
          <h1 className="prose-display mt-1 text-3xl text-paper-50">Economic Sandbox</h1>
        </div>
        <Clock day={run.day} step={step} />
      </header>

      <div className="grid items-start gap-4 lg:grid-cols-[minmax(0,1fr)_21rem]">
        <div className="min-w-0 space-y-4">
          <section aria-label="Trade atlas" className="overflow-hidden rounded-card border border-ink-600 bg-ink-850 shadow-lift">
            <div className="flex flex-wrap items-center justify-between gap-2 border-b border-ink-600 p-3">
              <div className="flex flex-wrap gap-1" role="group" aria-label="Map labels">
                {(["country", "region", "city"] as const).map((key) => (
                  <Button key={key} size="sm" variant={scale === key ? "ghost" : "quiet"}
                    aria-pressed={scale === key} onClick={() => setScale(key)}>
                    {{ country: "Countries", region: "Regions", city: "Cities" }[key]}
                  </Button>
                ))}
              </div>
              <Button onClick={browse} aria-haspopup="dialog">
                <svg aria-hidden="true" viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.6" className="size-4">
                  <circle cx="8" cy="8" r="5.75" /><path d="m12.5 12.5 5 5" />
                </svg>
                Find a market
              </Button>
            </div>
            <TradeMap places={places} flows={run.routes} selected={selected}
              selectionKey={selection.key} showLabel={selection.id !== null} onSelect={select} />
            <div className="flex flex-wrap gap-x-5 gap-y-2 border-t border-ink-600 px-4 py-3 text-xs text-paper-300">
              <span><span className="text-accent-300">◆</span> Exporter</span>
              <span>○ Importer</span>
              <span><span className="text-danger-300">!</span> Disruption</span>
              <span className="ml-auto tabular-nums">{number.format(run.routes.reduce((sum, route) => sum + route.tonnes, 0))} t/day shipped</span>
            </div>
          </section>

          <div className="flex flex-wrap items-center justify-between gap-3 text-xs text-paper-300">
            <div>
              <p className="font-medium text-paper-100">Baseline from {date(checkpoint.day)}</p>
              <p className="mt-1">Runs alongside your experiment without new events.</p>
            </div>
            <div className="flex flex-wrap gap-2">
              <Button size="sm" onClick={() => {
                dispatch({ type: "setBaseline" });
                setNotice("New baseline saved for this visit. Both runs now start here.");
              }}>Set baseline</Button>
              <Button size="sm" disabled={run === checkpoint} onClick={() => setConfirm("restore")}>Restore</Button>
              <Button size="sm" variant="quiet" onClick={() => setConfirm("reset")}>Reset</Button>
            </div>
          </div>
          <p role="status" className="rounded-md bg-ink-800 px-4 py-3 text-sm leading-relaxed text-paper-200">
            {notice || (!latest
              ? "Try closing Rouen’s port for 30 days. Advance a week and compare wheat prices in Recife."
              : "Latest event · " + date(latest.day) + " · " + latest.message)}
          </p>
        </div>
        <MarketPanel place={place} run={run} reference={reference} select={select} apply={apply} />
      </div>

      <div className="grid gap-4 lg:grid-cols-[minmax(0,1fr)_21rem]">
        <MarketComparison run={run} reference={reference} selected={selected} select={select} browse={browse} />
        <section className="min-w-0 rounded-card border border-ink-600 bg-ink-800 p-4">
          <h2 className="prose-display text-xl">Event log</h2>
          {run.log.length === 0 && <p className="mt-3 text-sm text-paper-300">Interventions and changes in supply appear here.</p>}
          <ol className="mt-2 max-h-72 divide-y divide-ink-600 overflow-y-auto">
            {run.log.map(({ day, message }, index) => (
              <li key={index} className="py-2 pr-2 text-sm">
                <span className="block text-xs text-accent-300">{date(day)}</span>{message}
              </li>
            ))}
          </ol>
        </section>
      </div>

      {finderOpen && <MarketFinder run={run} reference={reference} scale={scale} select={select} close={closeFinder} />}
      <Disclosure title="How the experiment works" description={`Illustrative figures · ${PLACES.length} markets · Refreshing clears the experiment`}>
        <p className="text-sm leading-relaxed">Select a market to reveal its label and trade routes. Countries, Regions and Cities change the label and search order. The figures describe each city’s local catchment. Quotes reflect daily orders, available harvest, freight and reserves.</p>
        <p className="text-sm leading-relaxed">Each resident needs 250 g of wheat a day. Mills aim to keep four days in stock. Closing an export port redirects buyers to their next available supplier. The exporting city can still buy locally.</p>
        <p className="text-sm leading-relaxed">Set baseline replaces your checkpoint with the current state, including closures in progress. Restore discards later changes. Runs stay in this page and never change any saved games.</p>
        <p className="text-xs text-paper-400">City locations and rounded population inputs adapted from <a className="underline" href="https://www.geonames.org/">GeoNames</a> (<a className="underline" href="https://creativecommons.org/licenses/by/4.0/">CC BY 4.0</a>). Map data from Natural Earth. Wheat flows are simulated.</p>
      </Disclosure>
      <ConfirmDialog open={confirm !== null} onClose={() => setConfirm(null)} onConfirm={rewind}
        title={confirm === "reset" ? "Reset the experiment?" : "Restore the baseline?"}
        confirmLabel={confirm === "reset" ? "Reset" : "Restore"}>
        {confirm === "reset" ? "This clears the current run and its checkpoint." : "Both runs return to the saved checkpoint. Later events will be discarded."}
      </ConfirmDialog>
    </div>
  );
}

// All simulation data is synthetic and page-local. Recheck the signed session
// on direct visits and discard the run when the admin identity changes.
export function EconomicSandboxPage() {
  const { data, isPending, error, refetch } = useSession();
  return (
    <PageContainer wide>
      {isPending ? <SkeletonText lines={4} />
        : error ? <div role="alert">Couldn’t verify access. <Button onClick={() => void refetch()}>Try again</Button></div>
        : data?.user.role === "admin" ? <Experiment key={data.user.id} />
        : <p>Not found.</p>}
    </PageContainer>
  );
}
