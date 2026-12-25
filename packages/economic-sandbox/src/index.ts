import { advance, createEconomy, intervene, type Economy, type Intervention } from "./engine";

export type { Economy, Intervention, Market, Route } from "./engine";
export { PLACES, placeFor, type Place, type PlaceId } from "./places";

export interface Sandbox {
  readonly run: Economy;
  readonly reference: Economy;
  readonly checkpoint: Economy;
}

export type SandboxCommand =
  | { type: "intervene"; event: Intervention }
  | { type: "advance"; days: number }
  | { type: "setBaseline" }
  | { type: "restore" }
  | { type: "reset" };

// Both branches share the checkpoint until a command produces a new economy.
function fromCheckpoint(checkpoint: Economy): Sandbox {
  return { run: checkpoint, reference: checkpoint, checkpoint };
}

export function createSandbox(): Sandbox {
  return fromCheckpoint(createEconomy());
}

/** Return the next experiment state without changing the supplied snapshots. */
export function runCommand(state: Sandbox, command: SandboxCommand): Sandbox {
  switch (command.type) {
    case "intervene":
      return { ...state, run: intervene(state.run, command.event) };
    case "advance":
      return {
        run: advance(state.run, command.days),
        reference: advance(state.reference, command.days),
        checkpoint: state.checkpoint,
      };
    case "setBaseline":
      return fromCheckpoint(state.run);
    case "restore":
      return fromCheckpoint(state.checkpoint);
    case "reset":
      return createSandbox();
    default:
      throw new RangeError("Unknown sandbox command.");
  }
}
