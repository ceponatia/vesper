// A command must never apply a disruption to the comparison run or overwrite the saved history.
import { expect, it } from "vitest";
import { createSandbox, runCommand } from "./index";

it("rejects a misspelled intervention from a script instead of closing the mill", () => {
  expect(() => runCommand(createSandbox(), {
    type: "intervene",
    // @ts-expect-error A JavaScript caller can bypass the intervention union.
    event: { kind: "prot", place: "rouen", days: 30 },
  })).toThrow(RangeError);
});

it("compares a port closure against an uninterrupted week and restores the saved history", () => {
  const start = createSandbox();
  const closed = runCommand(start, {
    type: "intervene", event: { kind: "port", place: "rouen", days: 30 },
  });
  const week = runCommand(closed, { type: "advance", days: 7 });
  expect(week.run.markets.rouen.portDays).toBe(23);
  expect(week.run.markets.recife.price).toBeGreaterThan(week.reference.markets.recife.price);
  expect(week.reference).toEqual(runCommand(start, { type: "advance", days: 7 }).run);
  expect(week.run.log.length).toBeGreaterThan(0);
  expect(runCommand(week, { type: "restore" })).toEqual(start);

  const saved = runCommand(week, { type: "setBaseline" });
  expect(saved.reference).toEqual(week.run);
  const reopened = runCommand(saved, { type: "advance", days: 23 });
  expect(reopened.run.markets.rouen.portDays).toBe(0);
  expect(reopened.reference).toEqual(reopened.run);
  const restored = runCommand(reopened, { type: "restore" });
  expect(restored.run).toEqual(week.run);
  expect(restored.reference).toEqual(week.run);
  expect(runCommand(restored, { type: "reset" })).toEqual(createSandbox());
});
