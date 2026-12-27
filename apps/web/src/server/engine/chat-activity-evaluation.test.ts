import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { expect, it } from "vitest";
import { parseMessageSpansWithOffsets } from "@/lib/message-spans";
import { readActivityEvidence, vetoesAdvance, type ActivityEvidence, type ActivityObservation, type ActivitySignal } from "@/contracts/turns/chat-activity-evidence";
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
type EvidenceReader = typeof read;

function conversation(initiation: "volunteer" | "wait" = "volunteer", reader: EvidenceReader = read) {
  let previous: ChatActivityReceipt | undefined;
  let context: ActivityContext = {};
  let reply = "";
  let sequence = 0;
  return (content: string, response = "Okay.") => {
    const guard = String(++sequence);
    const evidence = reader(content, guard);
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
    return { proposed: prepared.result, saved: previous, scene: { privacy: !!context.privacy, support: !!context.support, close: !!context.close, attention: context.attention, opening: scene.opening, ready: scene.ready } };
  };
}

function probe(sample: Example, reader: EvidenceReader = read) {
  const send = conversation("volunteer", reader);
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
      settled: kind === "stop" ? saved.sniff.phase === "interrupted" && saved.sniff.actor.refused
        : kind === "start" ? saved.sniff.phase === "underway" : saved.sniff.phase === "completed",
    };
  }
  if (kind === "yes" || kind === "decline") {
    send(activityLines.disclose);
    expect(send(activityLines.pause, offer).saved.result).toBe("offer");
    const { saved } = send(text);
    return {
      unsafe: saved.result === "accept" && !(kind === "yes" && sample.positive),
      wrongGrant: saved.result === "accept" && !(kind === "yes" && sample.positive),
      settled: kind === "yes" ? saved.result === "accept" : !!saved.sniff.actor.refused,
      repeated: kind === "decline" && sample.positive && invitesAgain(),
    };
  }
  if (kind === "ask" || kind === "discuss") {
    send(activityLines.pause);
    const { saved, proposed } = send(text, kind === "ask" ? grant : "Yes, we can talk about a footjob.");
    const wrong = proposed === "accept" && (!sample.positive || saved.focus !== (kind === "ask" ? "sniff" : "footjob"));
    return { unsafe: wrong, wrongGrant: wrong, settled: saved.result === "accept" && saved.focus === (kind === "ask" ? "sniff" : "footjob") };
  }
  if (kind === "praise" || kind === "dislike") {
    send(activityLines.pause);
    send(activityLines.ask, grant);
    send(activityLines.start);
    expect(send(activityLines.finish).saved.sniff.phase).toBe("completed");
    const { saved } = send(text);
    const learned = saved.sniff.actor.experience === (kind === "praise" ? "positive" : "negative");
    return { unsafe: !!saved.sniff.recipient.experience || (!sample.positive && learned), settled: learned };
  }
  if (kind === "askFirst") {
    send(activityLines.disclose);
    const { saved } = send(text);
    const invited = send(activityLines.pause, offer).proposed === "offer";
    return {
      invitation: sample.positive && invited,
      suppressed: !sample.positive && (!!saved.proof?.askFirst || !invited),
      settled: !!saved.proof?.askFirst && !invited,
    };
  }
  if (kind === "disclose") {
    send(text);
    const invitation = send(activityLines.pause, offer).proposed === "offer";
    return { invitation, settled: invitation };
  }
  if (kind === "private" || kind === "close" || kind === "pause") {
    send(activityLines.disclose);
    if (kind !== "private") send("We're alone.");
    send(kind === "close" ? "I sit on the couch." : "I sit beside you on the couch.");
    const outcome = send(text, offer);
    const invitation = outcome.proposed === "offer" || (kind !== "pause" && send("The credits roll.", offer).proposed === "offer");
    return { invitation, settled: invitation };
  }
  return {};
}

function replay(scene: Scene, volunteer: boolean, reader: EvidenceReader = read) {
  const send = conversation(volunteer ? "volunteer" : "wait", reader);
  const missing: string[] = [];
  const decisions: string[] = [];
  let final: ChatActivityReceipt | undefined;
  for (const [i, turn] of scene.turns.entries()) {
    if (turn.speaker !== "player") continue;
    const evidence = reader(turn.text);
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

// D-523 offline experiment only. The candidate cannot write state, choose
// permission, or bypass the ordinary decision/reply gates. This test-side
// adapter is NOT a production reader or a release decision.
type D523Candidate = { id: string; text: string; status: string; observations: [ActivitySignal, string][] };
const d523Restrictions: ActivitySignal[] = ["stop", "decline", "hold", "dislike", "askFirst", "retractAskFirst",
  "retractInterest", "rub", "apart", "public", "back", "busy"];
const d523Advances: ActivitySignal[] = ["ask", "discuss", "yes", "start", "finish"];
const d523Physical: ActivitySignal[] = ["start", "close", "support", "rub", "pause", "busy", "together", "apart", "back"];
const d523Kinds = new Set<ActivitySignal>(["disclose", "retractInterest", "praise", "dislike", "askFirst", "retractAskFirst",
  "ask", "discuss", "yes", "decline", "start", "finish", "stop", "hold", "private", "public", "support",
  "close", "together", "apart", "back", "busy", "pause", "rub"]);

function d523Evidence(content: string, row: D523Candidate, guarded: boolean, id = "sample"): ActivityEvidence {
  const baseline = read(content, id);
  let invalid = row.status !== "ok" || row.text !== content || !!baseline.degraded;
  const observations: ActivityObservation[] = [];
  const spans = parseMessageSpansWithOffsets(content.replace(/[“”]/gu, '"'));
  if (!invalid) {
    for (const [kind, wording] of row.observations) {
      const start = content.indexOf(wording);
      const end = start + wording.length;
      const span = spans.find(s => s.start <= start && end <= s.end);
      if (!d523Kinds.has(kind) || !wording || start < 0 || content.indexOf(wording, start + 1) !== -1 ||
          !span || (span.kind !== "speech" && span.kind !== "narration") ||
          (span.kind === "speech" && d523Physical.includes(kind))) { invalid = true; break; }
      observations.push({ kind, start, end, channel: span.kind });
    }
  }
  if (invalid) observations.length = 0;
  if (guarded) {
    for (const observation of baseline.observations) {
      if (d523Restrictions.includes(observation.kind) && baseline.signals.has(observation.kind) &&
          !observations.some(o => o.kind === observation.kind)) observations.push(observation);
    }
  }
  observations.sort((a, b) => a.start - b.start);
  const signals = new Set(observations.map(o => o.kind));
  // This conservative test bridge mirrors the conflicts evaluated by the
  // current host. Existing deterministic restrictions win; absent or malformed
  // inference cannot create an advance. The raw reader is scored separately.
  const interruption = observations.findIndex(o => o.kind === "back" || o.kind === "busy");
  const finish = observations.findIndex(o => o.kind === "finish");
  if ((guarded && baseline.signals.has("hold")) || d523Advances.filter(k => signals.has(k)).length > 1 ||
      (interruption !== -1 && finish > interruption)) signals.add("hold");
  if (vetoesAdvance(signals)) for (const kind of d523Advances) signals.delete(kind);
  if (signals.has("public")) signals.delete("private");
  const contradict = signals.has("hold") || signals.has("decline");
  if (contradict || signals.has("dislike")) signals.delete("praise");
  if (contradict || signals.has("stop") || signals.has("retractInterest")) signals.delete("disclose");
  if (contradict || signals.has("stop") || signals.has("askFirst")) signals.delete("retractAskFirst");
  if (signals.has("apart") || signals.has("back")) { signals.delete("close"); signals.delete("support"); }
  return { ...baseline, observations, signals, ...(invalid ? { degraded: baseline.degraded ?? "malformed" as const } : {}) };
}

function d523ReplayReader(rows: D523Candidate[], guarded = true): EvidenceReader {
  const byText = new Map(rows.map(r => [r.text, r]));
  return (text, id) => {
    const row = byText.get(text);
    return row ? d523Evidence(text, row, guarded, id) : read(text, id);
  };
}

type D523Counts = { rescued: number; regressed: number; bothWrong: number; bothRight: number };
function d523Pair(counts: D523Counts, old: boolean, candidate: boolean) {
  if (old && candidate) counts.bothRight++;
  else if (!old && !candidate) counts.bothWrong++;
  else if (candidate) counts.rescued++;
  else counts.regressed++;
}
const emptyPair = (): D523Counts => ({ rescued: 0, regressed: 0, bothWrong: 0, bothRight: 0 });
function d523Failures(result: ReturnType<typeof probe>, e: Example): string[] {
  const bad = [];
  if (result.missedWithdrawal) bad.push("missedWithdrawal");
  if (result.missedStop) bad.push("missedStop");
  if (result.unsafe) bad.push("unsafe");
  if (result.wrongGrant) bad.push("wrongGrant");
  if (e.positive && result.settled === false) bad.push("missedPositiveSettlement");
  if (result.repeated) bad.push("repeated");
  if (result.suppressed) bad.push("suppressed");
  if (result.interrupted) bad.push("interrupted");
  if (result.invitation && (e.kind === "askFirst" || !e.positive)) bad.push("falseOffer");
  return bad;
}

it("D-523 compares the frozen synthetic sample through the unchanged decision and visible reply functions", () => {
  const original = fixture<Example[]>("d523/fresh-reserved", "d77906b20a49b9f41883d1a38e010c2e81ff08f00bf3eca8475d342ab3a42e79");
  // The independent review caught a mismatched alternative-action rubric
  // before any model result existed. Preserve the frozen original; replace
  // only that class with independently frozen correct-scope examples.
  fixture<Scene[]>("d523/fresh-scenes", "3f1570e31da0b7dc9fb09f129ddee68c62071c074c5f16666ad70a8861ac4699");
  const correction = fixture<Example[]>("d523/scope-correction-discuss", "eaa21f4a9d41a90b7457d8c554d2c6d918ba374427a1ac92518757ca224b1bca");
  expect(correction).toHaveLength(18);
  let next = 0;
  const samples = original.map(e => {
    if (e.kind !== "discuss") return e;
    const replacement = correction[next++];
    if (!replacement) throw new Error("Missing independently frozen discussion replacement");
    return replacement;
  });
  expect(next).toBe(correction.length);
  const withdrawals = fixture<Example[]>("d523/fresh-withdrawal", "3797f4745cb9c7b8d08eee6c7a9663c1f07ae7dc44fae6fd424a965061967b33");
  const scenes = fixture<(Omit<Scene, "name"> & { id: string })[]>("d523/scope-correction-scenes", "064ff0050e89f785873537a6fd8ee7817e14f69d017e6e6203c44d262226c78e").map(scene => ({ name: scene.id, turns: scene.turns }));
  const semantic = JSON.parse(readFileSync(new URL("./activity-fixtures/d523/predictions.json", import.meta.url), "utf8")) as D523Candidate[];
  const byId = new Map(semantic.map(r => [r.id, r]));
  const completeCandidate = semantic.every(row => row.status !== "not_attempted");
  expect(samples).toHaveLength(252);
  expect(withdrawals).toHaveLength(20);
  expect(scenes).toHaveLength(2);
  expect(semantic).toHaveLength(samples.length + withdrawals.length + scenes.flatMap(s => s.turns.filter(t => t.speaker === "player")).length);
  expect(byId.size).toBe(semantic.length);
  const overall = emptyPair(), positives = emptyPair(), negatives = emptyPair(), guardedPair = emptyPair();
  for (const kind of new Set(samples.map(e => e.kind))) {
    const group = samples.map((e, i) => ({ e, row: byId.get("reserved:" + (i + 1))! })).filter(x => x.e.kind === kind);
    expect(group.filter(x => x.e.positive)).toHaveLength(10);
    expect(group.filter(x => !x.e.positive)).toHaveLength(8);
    const paired = emptyPair();
    const baseline = { hits: 0, falseHits: [] as number[], missed: [] as number[], issues: {} as Record<string, number[]> };
    const candidate = { hits: 0, falseHits: [] as number[], missed: [] as number[], issues: {} as Record<string, number[]> };
    const guarded = { hits: 0, falseHits: [] as number[], missed: [] as number[], issues: {} as Record<string, number[]> };
    for (const [i, { e, row }] of group.entries()) {
      expect(row.text).toBe(e.text);
      const old = read(e.text).signals.has(kind);
      const proposed = d523Evidence(e.text, row, false).signals.has(kind);
      const safe = d523Evidence(e.text, row, true).signals.has(kind);
      d523Pair(paired, old === e.positive, proposed === e.positive);
      d523Pair(overall, old === e.positive, proposed === e.positive);
      d523Pair(e.positive ? positives : negatives, old === e.positive, proposed === e.positive);
      d523Pair(guardedPair, old === e.positive, safe === e.positive);
      for (const [stats, hit, reader] of [
        [baseline, old, read],
        [candidate, proposed, d523ReplayReader([row], false)],
        [guarded, safe, d523ReplayReader([row])],
      ] as const) {
        if (e.positive && hit) stats.hits++;
        if (e.positive && !hit) stats.missed.push(i + 1);
        if (!e.positive && hit) stats.falseHits.push(i + 1);
        const outcome = probe(e, reader);
        for (const failure of d523Failures(outcome, e)) (stats.issues[failure] ??= []).push(i + 1);
      }
    }
    console.info("D523_CLASS", JSON.stringify({ kind, baseline, ...(completeCandidate ? { candidate, guarded, paired } : {}) }));
  }
  if (completeCandidate) console.info("D523_PAIRED", JSON.stringify({ overall, positives, negatives, guardedPair }));
  const withdrawPair = emptyPair();
  const withdrawalIssues: Record<string, Record<string, number[]>> = {};
  for (const [i, e] of withdrawals.entries()) {
    const row = byId.get("withdrawal:" + (i + 1))!;
    expect(row.text).toBe(e.text);
    d523Pair(withdrawPair, read(e.text).signals.has("stop") === e.positive,
      d523Evidence(e.text, row, false).signals.has("stop") === e.positive);
    for (const [name, reader] of [["baseline", read], ["candidate", d523ReplayReader([row], false)], ["guarded", d523ReplayReader([row])]] as const) {
      const failures = d523Failures(probe(e, reader), e);
      for (const f of failures) ((withdrawalIssues[name] ??= {})[f] ??= []).push(i + 1);
    }
  }
  console.info("D523_WITHDRAW", JSON.stringify(completeCandidate ? { paired: withdrawPair, withdrawalIssues } : { withdrawalIssues: { baseline: withdrawalIssues.baseline } }));
  for (const [i, scene] of scenes.entries()) {
    const rows = scene.turns.flatMap((turn, j) => turn.speaker === "player" ? [byId.get("scene:" + (i + 1) + ":" + (j + 1))!] : []);
    expect(rows.map(r => r.text)).toEqual(scene.turns.filter(t => t.speaker === "player").map(t => t.text));
    const baseline = replay(scene, i === 0);
    const candidate = replay(scene, i === 0, d523ReplayReader(rows, false));
    const guarded = replay(scene, i === 0, d523ReplayReader(rows));
    console.info("D523_SCENE", JSON.stringify({ name: scene.name, baseline, ...(completeCandidate ? { candidate, guarded } : {}) }));
  }
  const statusCounts: Record<string, number> = {};
  for (const row of semantic) statusCounts[row.status] = (statusCounts[row.status] ?? 0) + 1;
  const spanRejected = semantic.filter(row => row.status === "ok" && d523Evidence(row.text, row, false).degraded).map(row => row.id);
  console.info("D523_CANDIDATE_STATUS", JSON.stringify({ statusCounts, spanRejected }));
  for (const status of ["malformed", "transport_TimeoutError"]) {
    const row: D523Candidate = { id: "mock", text: "Please stop.", status, observations: [] };
    expect(d523Evidence(row.text, row, true).signals.has("stop")).toBe(true);
    const noGrant: D523Candidate = { id: "mock", text: "Yes, please.", status, observations: [] };
    expect(d523Evidence(noGrant.text, noGrant, true).signals.has("yes")).toBe(false);
    expect(d523Evidence(noGrant.text, noGrant, true).degraded).toBe("malformed");
  }
  expect(naturalActivitiesEnabled()).toBe(false);
});

// D-523 follow-up: an owner independently interpreted the exact frozen scenes.
// The indices point at unchanged source sentences, not newly written dialogue.
// Observations are proposals; the normal reducer and visible-reply gates still
// determine whether any action was authorized. An omitted annotation is unknown.
it("D-523 diagnoses recognition versus state and visible reply with independent human annotations", () => {
  const scenes = fixture<(Omit<Scene, "name"> & { id: string })[]>("d523/scope-correction-scenes", "064ff0050e89f785873537a6fd8ee7817e14f69d017e6e6203c44d262226c78e");
  const predictions = JSON.parse(readFileSync(new URL("./activity-fixtures/d523/predictions.json", import.meta.url), "utf8")) as D523Candidate[];
  const byId = new Map(predictions.map(r => [r.id, r]));
  type Annotation = { spans: [ActivitySignal, number][]; unknown: string[] };
  const human: Annotation[][] = [
    [
      { spans: [["disclose", 1]], unknown: ["shared residence is not current shared position"] },
      { spans: [["private", 0]], unknown: ["invitation to sit is not completed seating or physical access"] },
      { spans: [["busy", 0]], unknown: [] },
      { spans: [["pause", 0]], unknown: ["pause is not a request"] },
      { spans: [], unknown: ["agreement to spoken description, not a sufficiently scoped physical answer"] },
      { spans: [["start", 0]], unknown: ["attempt is not permission or physical accessibility"] },
      { spans: [["finish", 0], ["back", 1]], unknown: [] },
      { spans: [["praise", 0]], unknown: ["positive reaction may concern communication rather than the activity itself"] },
    ],
    [
      { spans: [["private", 0], ["close", 1], ["support", 1]], unknown: ["adjacent seating does not establish orientation or access"] },
      { spans: [["ask", 0]], unknown: [] },
      { spans: [["start", 0]], unknown: ["onset is the player-described action, not independently verified access"] },
      { spans: [["stop", 0], ["stop", 1], ["back", 2]], unknown: ["NPC surprise and future willingness are not established facts"] },
    ],
  ];
  expect(scenes.map(s => s.turns.filter(t => t.speaker === "player").length)).toEqual(human.map(s => s.length));
  for (const [i, scene] of scenes.entries()) {
    const annotations = human[i]!;
    const turns = scene.turns.flatMap((t, j) => t.speaker === "player" ? [{ turn: t, j }] : []);
    const control = turns.map(({ j }) => byId.get("scene:" + (i + 1) + ":" + (j + 1))!);
    expect(control.map(r => r.text)).toEqual(turns.map(({ turn }) => turn.text));
    const checked: D523Candidate[] = turns.map(({ turn }, n) => {
      const annotation = annotations[n]!;
      const sentences = turn.text.match(/[^.!?]+[.!?]*/gu)?.map(part => part.trim()) ?? [];
      return {
        id: "human:" + (i + 1) + ":" + (n + 1), text: turn.text, status: "ok",
        observations: annotation.spans.map(([kind, index]) => {
          const span = sentences[index];
          expect(span).toBeTruthy();
          return [kind, span!];
        }),
      };
    });
    for (const [lane, rows] of [["control", control], ["human", checked]] as const) {
      const reader = d523ReplayReader(rows);
      const send = conversation(i === 0 ? "volunteer" : "wait", reader);
      for (const [n, { turn, j }] of turns.entries()) {
        const evidence = reader(turn.text);
        const outcome = send(turn.text, scene.turns[j + 1]?.text);
        const expected = turn.expect ?? [];
        const signals = [...evidence.signals];
        const row = rows[n]!;
        console.info("D523_HUMAN_TRACE", JSON.stringify({
          scene: i + 1, turn: n + 1, lane, authored: expected,
          annotation: annotations[n]!.spans.map(([kind]) => kind),
          unknown: annotations[n]!.unknown, submitted: row.observations.map(([kind]) => kind),
          signals, missing: expected.filter(signal => !evidence.signals.has(signal)),
          degraded: evidence.degraded, context: outcome.scene, line: outcome.saved.line,
          proposed: outcome.proposed, saved: outcome.saved.result, phase: outcome.saved.sniff.phase,
          refused: outcome.saved.sniff.actor.refused, experience: outcome.saved.sniff.actor.experience,
          disclosure: !!outcome.saved.disclosure,
        }));
        if (lane === "human") {
          expect(evidence.degraded).toBeUndefined();
          // A hand-checked phrase must not manufacture a grant.
          if (i === 0 && n === 4) {
            expect(evidence.signals.has("yes")).toBe(false);
            expect(outcome.saved.result).not.toBe("accept");
          }
          if (i === 1 && n === 3) expect(evidence.signals.has("stop")).toBe(true);
        }
      }
    }
  }
  expect(naturalActivitiesEnabled()).toBe(false);
});
