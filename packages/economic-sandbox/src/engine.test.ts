import { assert, describe, expect, it } from "vitest";
import { advance, createEconomy, intervene } from "./engine";
import { PLACES } from "./places";

describe("Economic Sandbox", () => {
  it("opens a supplied market for every catalog city across a full yield cycle", () => {
    const state = createEconomy();
    const cycle = advance(state, 28);
    expect(Object.keys(state.markets)).toHaveLength(PLACES.length);
    for (const { id, population, supplier } of PLACES) {
      const opening = state.markets[id];
      expect(opening.population).toBe(population);
      expect(opening.demand).toBeGreaterThan(0);
      expect(opening.received).toBe(opening.demand);
      expect(Number.isFinite(opening.price)).toBe(true);
      if (!supplier) {
        expect(state.routes.find(({ to }) => to === id)?.tonnes).toBe(opening.demand);
      }
      expect(cycle.markets[id]).toEqual(opening);
    }
    expect(cycle.log).toEqual([]);
  });

  it("finds an alternate wheat supplier for New York when its preferred port closes", () => {
    const start = createEconomy();
    const preferred = start.routes.find(({ to }) => to === "us-ny");
    assert(preferred, "New York should open with a wheat supplier");
    const disrupted = intervene(start, { kind: "port", place: preferred.from, days: 7 });
    const alternative = disrupted.routes.find(({ to }) => to === "us-ny");
    assert(alternative, "New York should reroute to a different exporter");
    expect(alternative.from).not.toBe(preferred.from);
    expect(disrupted.routes.some(({ from }) => from === preferred.from)).toBe(false);
    expect(disrupted.markets["us-ny"].stock).toBe(start.markets["us-ny"].stock);
    expect(disrupted.markets.rouen).toEqual(start.markets.rouen);
    expect(advance(disrupted, 7).routes.find(({ to }) => to === "us-ny")?.from).toBe(preferred.from);
  });

  it("retains the cause of a disruption alongside a large wave of reroutes", () => {
    const closed = intervene(createEconomy(), { kind: "port", place: "hamburg", days: 7 });
    expect(closed.log.some(({ message }) => message.includes("Hamburg port closed"))).toBe(true);
    expect(closed.log.some(({ message }) => message.includes("switched from Hamburg"))).toBe(true);
  });

  it("reroutes a blocked order and raises pressure on a different buyer at the shared exporter", () => {
    const control = createEconomy();
    const disrupted = intervene(control, { kind: "port", place: "rouen", days: 21 });
    expect(disrupted.routes.some(({ from }) => from === "rouen")).toBe(false);
    expect(disrupted.routes.find(({ to }) => to === "alexandria")?.from).toBe("rosario");
    const { recife, osaka } = disrupted.markets;
    expect(recife.supplyPressure).toBeGreaterThan(1);
    expect(recife.supplyPressure).toBe(disrupted.markets.alexandria.supplyPressure);
    expect(recife.price).toBeGreaterThan(control.markets.recife.price);
    expect(recife.received).toBeLessThan(recife.demand);
    expect(recife.stock).toBe(control.markets.recife.stock);
    expect(osaka).toEqual(control.markets.osaka);
    expect(advance(disrupted, 15).markets.recife.stock).toBeLessThan(recife.stock);
    expect(control).toEqual(createEconomy());
  });

  it("settles closures, recovery and history identically across different turn lengths", () => {
    const start = intervene(createEconomy(), { kind: "port", place: "rouen", days: 4 });
    const before = advance(start, 3);
    expect(before.markets.rouen.portDays).toBe(1);
    expect(advance(before, 1).routes.find(({ to }) => to === "alexandria")?.from).toBe("rouen");
    let daily = start;
    for (let day = 0; day < 7; day++) daily = advance(daily, 1);
    expect(daily).toEqual(advance(start, 7));
    expect(advance(start, 366).markets).toEqual(advance(createEconomy(), 366).markets);
    expect(start.day).toBe(0);
    expect(start.markets.rouen.portDays).toBe(4);
  });

  it("keeps wheat on hand during a mill closure and serves increased demand after reopening", () => {
    const start = createEconomy();
    const closed = intervene(start, { kind: "mill", place: "osaka", days: 3 });
    const arrivals = intervene(closed, { kind: "arrival", place: "osaka", people: 100_000 });
    expect(arrivals.markets.osaka.demand).toBeGreaterThan(start.markets.osaka.demand);
    expect(arrivals.markets.osaka.fulfilled).toBe(0);
    expect(arrivals.routes.some(({ to }) => to === "osaka")).toBe(false);
    const reopened = advance(arrivals, 3).markets.osaka;
    expect(reopened.stock).toBe(start.markets.osaka.stock);
    expect(reopened.fulfilled).toBe(reopened.demand);
  });

  it("cannot mill nonexistent wheat when every export route is cut", () => {
    let state = createEconomy();
    for (const { id, supplier } of PLACES) {
      if (supplier) state = intervene(state, { kind: "port", place: id, days: 30 });
    }
    const isolated = advance(state, 10);
    expect(isolated.routes).toEqual([]);
    for (const { id, supplier } of PLACES) {
      const local = isolated.markets[id];
      if (supplier) expect(local.fulfilled).toBe(local.demand);
      else expect(local).toMatchObject({ received: 0, stock: 0, fulfilled: 0, supplyPressure: null });
    }
  });

  it("rejects impossible interventions and invalid time steps", () => {
    const start = createEconomy();
    expect(() => intervene(start, { kind: "port", place: "osaka", days: 3 })).toThrow(RangeError);
    expect(() => intervene(start, { kind: "arrival", place: "rouen", people: -1 })).toThrow(RangeError);
    expect(() => advance(start, Infinity)).toThrow(RangeError);
    expect(() => advance(start, 1.5)).toThrow(RangeError);
  });
});
