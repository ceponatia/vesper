import { expect, it } from "vitest";
import { readActivityEvidence } from "@/contracts/turns/chat-activity-evidence";
import { activityLines } from "@/contracts/turns/chat-intimate";
import { projectActivityContext, type ActivityContext, type ActivitySituation } from "./chat-activity-context";

function step(previous: ActivityContext, content: string, change: Partial<ActivitySituation> = {}) {
  const evidence = readActivityEvidence({ speaker: "p", listener: "n", content, source: { id: "row", version: "v" } });
  return projectActivityContext(previous, evidence, {
    presence: "present", changedPlace: false, withinPlaceMove: false, reset: false,
    facts: { occupied: false, feetBare: true }, ...change,
  });
}

it("grounds a later opening once, without bundling proximity and privacy", () => {
  const seated = step({}, "I sit beside you on the couch.", { withinPlaceMove: true });
  expect(seated.positioned).toBe(true);
  expect(seated.ready).toBe(false);
  const privacy = step(seated.context, "We're alone.");
  expect(privacy.ready).toBe(true);
  expect(privacy.opening).toBe(false);
  const credits = step(privacy.context, "The credits roll.");
  expect(credits.opening).toBe(true);
  expect(step(credits.context, "The credits roll.").opening).toBe(false);
});

it("cannot move the NPC or change coverage and resource claims", () => {
  const initial = step({}, activityLines.pause);
  expect(initial.opening).toBe(true);
  const left = step(initial.context, "I leave.", { changedPlace: true, presence: "unknown" });
  const quiet = step(left.context, "A moment passes.");
  expect(quiet.available).toBe(false);
  expect(step(quiet.context, "We're alone.").ready).toBe(false);
  expect(step(quiet.context, "I sit beside him on the couch.").available).toBe(false);
  expect(step(quiet.context, activityLines.pause).ready).toBe(true);
  for (const facts of [{ occupied: true, feetBare: true }, { occupied: false, feetBare: false }]) {
    expect(step({}, activityLines.pause, { facts }).opening).toBe(false);
  }
});

it("cannot open from quoted stage directions or over a refusal", () => {
  const setup = "I sit beside you on the couch. We're alone. The credits roll.";
  expect(step({}, setup).opening).toBe(true);
  expect(step({}, '“' + setup + '”').opening).toBe(false);
  expect(step({}, "No. " + setup).opening).toBe(false);
  const scene = step({}, "I sit beside you on the couch. We're alone.").context;
  expect(step(scene, "A guest joins us. The credits roll.").opening).toBe(false);
  expect(step(scene, "I press play and then pause the movie and then press play.").opening).toBe(false);
});
