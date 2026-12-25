import { PLACES, placeFor, type PlaceId } from "./places";

export interface Market {
  population: number;
  /** Wheat in the mill at the start of the day, in tonnes. */
  stock: number;
  /** Today's wheat quote in USD per tonne. */
  price: number;
  /** Orders at the selected source divided by available harvest. */
  supplyPressure: number | null;
  /** Daily tonnes required, delivered and milled respectively. */
  demand: number;
  received: number;
  fulfilled: number;
  portDays: number;
  millDays: number;
}

export interface Route {
  from: PlaceId;
  to: PlaceId;
  tonnes: number;
}

export interface Economy {
  day: number;
  markets: Record<PlaceId, Market>;
  routes: Route[];
  log: { day: number; message: string }[];
}

export type Intervention =
  | { kind: "port" | "mill"; place: PlaceId; days: number }
  | { kind: "arrival"; place: PlaceId; people: number };

// Illustrative catchments and daily production, not live commodity data.
// Each importer has a preferred source and two contracted alternatives.
const CAPACITY = { vancouver: 2450, rosario: 1500, rouen: 1750 };
type Source = keyof typeof CAPACITY;

const SUPPLIERS: Record<PlaceId, Source[]> = {
  vancouver: ["vancouver"],
  rosario: ["rosario"],
  rouen: ["rouen"],
  alexandria: ["rouen", "rosario", "vancouver"],
  recife: ["rosario", "vancouver", "rouen"],
  osaka: ["vancouver", "rouen", "rosario"],
};

function dailyDemand(population: number) {
  return Math.ceil(population / 4000); // 250 g per resident per day
}

function market(population: number): Market {
  const demand = dailyDemand(population);
  return {
    population, demand, stock: demand * 4, received: 0, fulfilled: 0,
    price: 0, supplyPressure: null, portDays: 0, millDays: 0,
  };
}

export function createEconomy(): Economy {
  const state: Economy = {
    day: 0,
    markets: {
      vancouver: market(2_800_000),
      rosario: market(1_600_000),
      rouen: market(1_200_000),
      alexandria: market(4_000_000),
      recife: market(3_200_000),
      osaka: market(4_800_000),
    },
    routes: [],
    log: [],
  };
  quote(state);
  return state;
}

function city(id: PlaceId) {
  return placeFor(id).city;
}

function record(state: Economy, message: string) {
  state.log.unshift({ day: state.day, message });
  state.log.length = Math.min(state.log.length, 40);
}

// Compute today's rates without moving inventory. Re-quoting after an
// intervention cannot settle another shipment before the clock advances.
function quote(state: Economy) {
  const { markets } = state;
  const requested = { vancouver: 0, rosario: 0, rouen: 0 };
  const orders = PLACES.map(({ id }) => {
    const local = markets[id];
    // A port closure blocks exports but leaves domestic supply available.
    const source = SUPPLIERS[id].find((port) => port === id || markets[port].portDays === 0);
    const restock = Math.min(Math.ceil(local.demand / 2), Math.max(0, local.demand * 4 - local.stock));
    const tonnes = local.millDays ? 0 : local.demand + restock;
    if (source) requested[source] += tonnes;
    return { id, source, tonnes };
  });

  state.routes = [];
  // A small 28-day production cycle gives the control run a changing quote.
  const yieldFactor = 1 + 0.08 * Math.sin((state.day % 28) * Math.PI / 14);
  for (const { id, source, tonnes } of orders) {
    const local = markets[id];
    // Share a constrained harvest proportionally, independent of city order.
    // Rounding down leaves fractional tonnes at the grower.
    const pressure = source ? requested[source] / Math.floor(CAPACITY[source] * yieldFactor) : 0;
    local.supplyPressure = source ? pressure : null;
    local.received = source ? Math.floor(tonnes / Math.max(1, pressure)) : 0;
    if (source && source !== id && local.received > 0) {
      state.routes.push({ from: source, to: id, tonnes: local.received });
    }
    local.fulfilled = local.millDays ? 0 : Math.min(local.stock + local.received, local.demand);
    const freight = source === id ? 0 : source === SUPPLIERS[id][0] ? 20 : 45;
    const shortage = Math.max(0, 1 - local.stock / (local.demand * 4));
    // A disconnected mill can only quote against its remaining reserve.
    local.price = Math.round((source ? 150 + 85 * pressure + freight : 400) + 100 * shortage);
  }
}

function copy(state: Economy): Economy {
  const markets = { ...state.markets };
  for (const { id } of PLACES) markets[id] = { ...markets[id] };
  return { ...state, markets, log: [...state.log] };
}

function checkQuantity(amount: number, limit: number) {
  if (!Number.isInteger(amount) || amount < 1 || amount > limit) {
    throw new RangeError(`Expected a whole number from 1 to ${limit}.`);
  }
}

export function intervene(state: Economy, event: Intervention): Economy {
  const next = copy(state);
  const local = next.markets[event.place];
  const name = city(event.place);
  if (event.kind === "arrival") {
    checkQuantity(event.people, 1_000_000);
    local.population += event.people;
    local.demand = dailyDemand(local.population);
    record(next, `${name} welcomed ${event.people.toLocaleString("en-US")} residents. Demand is now ${local.demand} t/day.`);
  } else if (event.kind === "port" || event.kind === "mill") {
    checkQuantity(event.days, 366);
    if (event.kind === "port" && !placeFor(event.place).supplier) {
      throw new RangeError("Only exporting ports can close.");
    }
    const key = event.kind === "port" ? "portDays" : "millDays";
    local[key] = Math.max(local[key], event.days);
    record(next, `${name} ${event.kind} closed for ${local[key]} more ${local[key] === 1 ? "day" : "days"}.`);
  } else {
    throw new RangeError("Unknown sandbox intervention.");
  }
  quote(next);
  traceChanges(next, state.routes);
  return next;
}

function traceChanges(state: Economy, previous: Route[]) {
  for (const { to } of previous) {
    if (!state.markets[to].millDays && !state.routes.some((route) => route.to === to)) {
      record(state, `${city(to)} has no open wheat route and must draw on reserves.`);
    }
  }
  for (const route of state.routes) {
    const before = previous.find(({ to }) => to === route.to);
    if (before?.from === route.from) continue;
    const change = before ? `switched from ${city(before.from)} to` : "resumed orders from";
    record(state, `${city(route.to)} ${change} ${city(route.from)} at ${route.tonnes} t/day.`);
  }
}

/** Advancing one week and seven single days must settle exactly the same trades. */
export function advance(state: Economy, days: number): Economy {
  checkQuantity(days, 366);
  const next = copy(state);
  for (let i = 0; i < days; i++) {
    next.day++;
    for (const { id, city } of PLACES) {
      const local = next.markets[id];
      const before = local.stock;
      local.stock += local.received - local.fulfilled;
      if (before > 0 && !local.stock) record(next, `${city} ran out of wheat reserves.`);
      if (local.portDays && --local.portDays === 0) record(next, `${city} port reopened.`);
      if (local.millDays && --local.millDays === 0) record(next, `${city} mill reopened.`);
    }
    const previous = next.routes;
    quote(next);
    traceChanges(next, previous);
  }
  return next;
}
