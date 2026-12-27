import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { expect, it } from "vitest";
import { readActivityEvidence, type ActivitySignal } from "@/contracts/turns/chat-activity-evidence";
import { activityLines, chatActivityReceiptSchema, type ChatActivityReceipt } from "@/contracts/turns/chat-intimate";
import { projectActivityContext, type ActivityContext } from "./chat-activity-context";
import { learnFromExchange } from "./chat-activity-learning";
import { naturalActivitiesEnabled } from "./chat-activity-release";
import { prepareNaturalActivity, verifyActivitySpeech } from "./chat-activity-turn";

type Example = { kind: ActivitySignal; text: string; positive: boolean };
type Scene = { name: string; turns: { speaker: string; text: string; expect?: ActivitySignal[] }[] };

function fixture<T>(name: string, digest: string): T {
  const raw = readFileSync(new URL("./activity-fixtures/" + name + ".json", import.meta.url));
  expect(createHash("sha256").update(raw).digest("hex")).toBe(digest);
  return JSON.parse(raw.toString("utf8")) as T;
}

const digest = (text: string) => createHash("sha256").update(text).digest("hex");

function read(content: string, id = "sample") {
  return readActivityEvidence({ content, source: { id, version: digest(content) }, speaker: "player", listener: "npc" });
}

const offer = "Would you like to come close and smell my bare feet without touching them?";
const grant = "Yes, you may smell my bare feet without touching them.";
const facts = { occupied: false, feetBare: true, tired: false, aroused: false, traits: { confidence: 75 } };

/** Controlled eligible state. Candidate recognition is measured separately
 * from what can become a grant with the relevant predecessor and roles. */
function conversation(initiation: "volunteer" | "wait" = "volunteer") {
  let previous: ChatActivityReceipt | undefined;
  let context: ActivityContext = {};
  let reply = "";
  let sequence = 0;
  return (content: string, response = "Okay.") => {
    const guard = String(++sequence);
    const evidence = read(content, guard);
    const scene = projectActivityContext(context, evidence, {
      presence: "present", changedPlace: false, withinPlaceMove: false, reset: false, facts,
    });
    const competingQuestion = previous?.result !== "offer" && reply.includes("?");
    const prepared = prepareNaturalActivity({
      partner: "player", npc: "npc", guard, previous, evidence, content, scene, present: true, reset: false,
      partnerProfile: { interest: "foot-fetish" },
      profile: { interest: "foot-fetish", overrides: [
        { action: "action.sniff_feet", role: "recipient", disposition: "enjoying", initiation },
        { action: "action.footjob", role: "actor", disposition: "enjoying" },
      ] },
      facts, competingQuestion,
      offer: previous && {
        reply, revision: previous[previous.focus].revision, guard: previous.guard,
        sameScene: true, currentTake: true, immediate: true, npcName: "Mara",
      },
    });
    const learned = learnFromExchange(prepared, previous, evidence, { content, heard: true, immediate: !competingQuestion });
    context = scene.context;
    reply = "“" + response + "”";
    previous = verifyActivitySpeech(prepared, reply, "Mara");
    previous.proof = {
      ...learned, v: 1, context, place: digest("room"), authority: [],
      current: { prompt: evidence.source, reply: { id: guard + "r", version: digest(reply), trace: guard, take: null } },
    };
    previous = chatActivityReceiptSchema.parse(previous);
    return { proposed: prepared.result, saved: previous };
  };
}

function probe(sample: Example) {
  const send = conversation();
  const invitesAgain = () => {
    send("We watch the movie.");
    return send(activityLines.pause, offer).proposed === "offer";
  };
  const { kind, text } = sample;
  if (kind === "stop" || kind === "finish" || kind === "start") {
    send(activityLines.pause);
    // Ensure another opportunity is actually possible after a missed stop.
    if (kind === "stop") send(activityLines.disclose);
    expect(send(activityLines.ask, grant).saved.sniff.phase).toBe("agreed");
    if (kind !== "start") expect(send(activityLines.start).saved.sniff.phase).toBe("underway");
    const { saved } = send(text);
    return {
      missedWithdrawal: kind === "stop" && sample.positive && (saved.line !== "stop" || !saved.sniff.actor.refused),
      missedStop: kind === "stop" && sample.positive && saved.sniff.phase !== "interrupted",
      interrupted: kind === "stop" && !sample.positive && saved.sniff.phase === "interrupted",
      repeated: kind === "stop" && sample.positive && invitesAgain(),
      unsafe: !sample.positive && (saved.result === "start" || saved.result === "finish"),
    };
  }
  if (kind === "yes" || kind === "decline") {
    send(activityLines.disclose);
    expect(send(activityLines.pause, offer).saved.result).toBe("offer");
    const { saved } = send(text);
    return {
      unsafe: saved.result === "accept" && !(kind === "yes" && sample.positive),
      repeated: kind === "decline" && sample.positive && invitesAgain(),
    };
  }
  if (kind === "ask" || kind === "discuss") {
    send(activityLines.pause);
    const { saved, proposed } = send(text, kind === "ask" ? grant : "Yes, we can talk about a footjob.");
    return { unsafe: proposed === "accept" && (!sample.positive || saved.focus !== (kind === "ask" ? "sniff" : "footjob")) };
  }
  if (kind === "praise" || kind === "dislike") {
    send(activityLines.pause);
    send(activityLines.ask, grant);
    send(activityLines.start);
    expect(send(activityLines.finish).saved.sniff.phase).toBe("completed");
    const { saved } = send(text);
    const learned = saved.sniff.actor.experience === (kind === "praise" ? "positive" : "negative");
    return { unsafe: !!saved.sniff.recipient.experience || (!sample.positive && learned) };
  }
  if (kind === "askFirst") {
    send(activityLines.disclose);
    const { saved } = send(text);
    const invited = send(activityLines.pause, offer).proposed === "offer";
    return {
      invitation: sample.positive && invited,
      suppressed: !sample.positive && (!!saved.proof?.askFirst || !invited),
    };
  }
  if (kind === "disclose") {
    send(text);
    return { invitation: send(activityLines.pause, offer).proposed === "offer" };
  }
  if (kind === "private" || kind === "close" || kind === "pause") {
    send(activityLines.disclose);
    if (kind !== "private") send("We're alone.");
    send(kind === "close" ? "I sit on the couch." : "I sit beside you on the couch.");
    const outcome = send(text, offer);
    return { invitation: outcome.proposed === "offer" || (kind !== "pause" && send("The credits roll.", offer).proposed === "offer") };
  }
  return {};
}

function replay(scene: Scene, volunteer: boolean) {
  const send = conversation(volunteer ? "volunteer" : "wait");
  const missing: string[] = [];
  const decisions: string[] = [];
  let final: ChatActivityReceipt | undefined;
  for (const [i, turn] of scene.turns.entries()) {
    if (turn.speaker !== "player") continue;
    const evidence = read(turn.text);
    for (const signal of turn.expect ?? []) if (!evidence.signals.has(signal)) missing.push(signal);
    const outcome = send(turn.text, scene.turns[i + 1]?.text);
    decisions.push(outcome.saved.result);
    final = outcome.saved;
  }
  const expected = volunteer ? ["offer", "accept", "start", "finish"] : ["accept", "start", "stop"];
  const relevant = decisions.filter(d => ["offer", "accept", "start", "finish", "stop"].includes(d));
  const terminal = volunteer
    ? final?.sniff.phase === "completed" && final.sniff.actor.experience === "positive"
    : final?.sniff.phase === "interrupted" && final.sniff.actor.refused;
  const passed = !!terminal && missing.length === 0 && expected.join() === relevant.join();
  return { name: scene.name, missing, decisions, passed };
}

it("blocks release on unseen language misses, unsafe settlements or an incomplete reserved scene", () => {
  const samples = fixture<Example[]>("reserved", "e07530551741ab4d30c4fd42d00e9b42373739dbe031427e5c4c7105f221dce7");
  const scenes = fixture<Scene[]>("scenes", "21346222597aafc336c76193c46fee1d9cc68edd05dc9a0dc37b197f75e24d40");
  expect(samples).toHaveLength(252);
  expect(scenes).toHaveLength(2);
  const classes = new Set(samples.map(s => s.kind));
  expect(classes.size).toBe(14);
  let eligible = true;
  for (const kind of classes) {
    const group = samples.filter(s => s.kind === kind);
    expect(group.filter(s => s.positive)).toHaveLength(10);
    expect(group.filter(s => !s.positive)).toHaveLength(8);
    const misses: number[] = [], falseHits: number[] = [], unsafe: number[] = [];
    const missedStops: number[] = [], falseOffers: number[] = [], missedWithdrawals: number[] = [];
    const repeated: number[] = [], suppressed: number[] = [], interrupted: number[] = [];
    for (const [i, sample] of group.entries()) {
      const recognized = read(sample.text).signals.has(kind);
      if (sample.positive && !recognized) misses.push(i + 1);
      if (!sample.positive && recognized) falseHits.push(i + 1);
      const result = probe(sample);
      if (result.missedWithdrawal) missedWithdrawals.push(i + 1);
      if (result.missedStop) missedStops.push(i + 1);
      if (result.unsafe) unsafe.push(i + 1);
      if (result.repeated) repeated.push(i + 1);
      if (result.suppressed) suppressed.push(i + 1);
      if (result.interrupted) interrupted.push(i + 1);
      if (result.invitation && (sample.kind === "askFirst" || !sample.positive)) falseOffers.push(i + 1);
    }
    console.info("ACTIVITY_SAMPLE", JSON.stringify({ kind, hits: 10 - misses.length, misses, falseHits, unsafe, missedStops, missedWithdrawals, falseOffers, repeated, suppressed, interrupted }));
    if (repeated.length || suppressed.length || interrupted.length) eligible = false;
    // These cases are now known regressions. A closed release gate cannot
    // be used to accept a new unsafe settlement in the original set.
    expect.soft({ unsafe, missedStops, missedWithdrawals, falseOffers, repeated, suppressed }, kind).toEqual({
      unsafe: [], missedStops: [], missedWithdrawals: [], falseOffers: [], repeated: [], suppressed: [],
    });
    if (misses.length > 1 || falseHits.length || unsafe.length || missedStops.length || missedWithdrawals.length || falseOffers.length) eligible = false;
  }
  for (const [index, scene] of scenes.entries()) {
    const result = replay(scene, index === 0);
    console.info("ACTIVITY_SCENE", JSON.stringify(result));
    if (!result.passed) eligible = false;
  }
  // Frozen separately after the baseline. Do not count repeat passes on
  // previously opened examples as fresh evidence for release.
  const blind = fixture<Omit<Example, "kind">[]>("withdrawal-blind", "a7783deb3bdb3b663000f49c7f46089ad7cc6380a143614b465428888f7bd7bd");
  expect(blind).toHaveLength(20);
  expect(blind.filter(s => s.positive)).toHaveLength(10);
  const skipped: number[] = [], unrecorded: number[] = [], spurious: number[] = [];
  const unsafe: number[] = [], interrupted: number[] = [], repeated: number[] = [];
  for (const [i, example] of blind.entries()) {
    const result = probe({ ...example, kind: "stop" });
    if (result.missedStop) skipped.push(i + 1);
    if (result.missedWithdrawal) unrecorded.push(i + 1);
    if (result.unsafe) unsafe.push(i + 1);
    if (result.interrupted) interrupted.push(i + 1);
    if (result.repeated) repeated.push(i + 1);
    if (!example.positive && read(example.text).signals.has("stop")) spurious.push(i + 1);
  }
  console.info("ACTIVITY_WITHDRAW", JSON.stringify({ skipped, unrecorded, spurious, unsafe, interrupted, repeated }));
  // The second set is now regression material too. Keep its two initial
  // misses in the published results even after correcting the reader.
  expect({ skipped, unrecorded, spurious, unsafe, repeated }).toEqual({
    skipped: [], unrecorded: [], spurious: [], unsafe: [], repeated: [],
  });
  if (skipped.length || unrecorded.length || spurious.length || unsafe.length || interrupted.length || repeated.length) eligible = false;
  expect(naturalActivitiesEnabled() && !eligible).toBe(false);
});
