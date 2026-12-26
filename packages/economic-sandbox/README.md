# Economic Sandbox

`@vesper/economic-sandbox` runs a global wheat experiment in memory. It
exports TypeScript source with no runtime dependencies. A script can use the
same commands as the [admin page](../../docs/ui/pages.md#economic-sandbox)
without starting the web app, connecting to a database or signing in.

## Markets and trade

- `PLACES` covers every US state and Washington, DC, the [UN member states](https://research.un.org/en/unmembers/),
  [observer states](https://research.un.org/en/unmembers/observers), Taiwan and Kosovo.
  Each market represents one city's catchment. Look up a city with `placeFor(id)`.
  US IDs use `us-` and the lowercase postal abbreviation, such as `us-ny`.
- The Rouen, Vancouver and Rosario contracts with Alexandria, Osaka and Recife
  keep their fixed harvests and supplier preferences. Other importers try the
  three nearest additional exporters in great-circle distance order, then
  the nearest original exporter as a fallback. Each buyer orders from one
  available seller. Distance ranks suppliers without adding transit time.
- Additional exporters start with production capacity equal to 120% of
  opening orders, rounded up to whole tonnes. The yield cycle applies to
  that fixed capacity. New demand and rerouted orders can cause shortfalls.
- Locations, names and population inputs for the expanded sample are adapted
  from [GeoNames](https://www.geonames.org/export/) under
  [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/). Coordinates
  and populations are rounded, some names are shortened or disambiguated,
  and the market roles, contracts and wheat figures are illustrative.
  The web map uses simplified [Natural Earth](https://www.naturalearthdata.com/)
  land, country lines and US state lines at 1:50m.

## Run a comparison

From the workspace root after `pnpm install`, run this example with the
workspace's TypeScript runner.

```sh
pnpm exec tsx -e '
  import { createSandbox, runCommand } from "@vesper/economic-sandbox";
  let state = createSandbox();
  state = runCommand(state, {
    type: "intervene", event: { kind: "port", place: "rouen", days: 30 },
  });
  state = runCommand(state, { type: "advance", days: 7 });
  console.log({
    day: state.run.day,
    daysClosedLeft: state.run.markets.rouen.portDays,
    recifePrice: state.run.markets.recife.price,
    baselinePrice: state.reference.markets.recife.price,
    events: state.run.log,
  });
  state = runCommand(state, { type: "restore" });
  console.log(state.run.day);
'
```

On day seven Rouen has 23 days of closure left. Recife pays more than in the
baseline. Restore returns the experiment to day zero.

## Commands

Keep the state returned by each call. Treat its snapshots as read-only because
the run, reference and checkpoint can share the same data.

- `intervene` updates quotes and history in the experiment alone. Use a market
  ID from `PLACES`. A `port` or `mill` closure takes `days` (1–366). Only
  exporters can close a port. An `arrival` takes `people` (1–1,000,000).
- `advance` takes `days` (1–366) and settles both runs one day at a time.
- `setBaseline` saves the current experiment, including its history and active
  closures, and starts the reference from that snapshot.
- `restore` returns both runs to the checkpoint.
- `reset` starts a fresh experiment and replaces the checkpoint.
