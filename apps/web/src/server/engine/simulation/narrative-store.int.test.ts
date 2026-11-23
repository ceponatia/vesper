import { and, asc, eq, gt } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import { narrativeCutSchema } from "@vesper/simulation-core/contracts/narrative";
import { newId } from "@/lib/ids";
import { deriveCommitmentId } from "@vesper/simulation-core/commitments";
import { deriveEngagementId } from "@vesper/simulation-core/engagements";
import {
  db,
  simBeliefs,
  simBranches,
  simEvents,
  simNarrativeCuts,
  simTemporalPressures,
  type Db,
} from "@/server/db";
import {
  ADMIT_AT_LOCKED_VERSION,
  expectAccepted,
  expectRejected,
  forkAtHead,
  gmPrincipal,
  npcPrincipal,
  seedSimBranch,
  simCommand,
  simulationPlayerFixture,
  simulationSuiteHarness,
  systemPrincipal,
} from "@/server/test-support";
import { prepareEngagementTurn, submitDurableConfirmNarratorResult } from "./arbiter-store";
import { submitDurableCreateCommitment } from "./commitment-store";
import { submitDurableAssignActorLod } from "./lod-store";
import { submitDurableOpenEngagement } from "./engagement-store";
import { loadPersistedCut, NarrativeCutVersionError, persistNarrativeCut } from "./narrative-cut-store";
import { loadSoftCanonProjection } from "./soft-canon-recorder";
import { submitDurableDemoteSoftCanon } from "./soft-canon-store";
import { readDurableSpaceBranch, submitDurableMoveActor } from "./space-store";

/**
 * E4.3 integration: persisted cuts (immutable, addressable, retryable),
 * narrator confirmation against the persisted row, the armed-disclosure
 * knowledge bridge, ruling-14 soft canon (record → reuse → audited
 * auto-promotion → storyteller demotion), fork replay parity, the
 * deliberator seam driven by stubs — zero model calls anywhere — and the
 * one-snapshot law: every cut input loads inside one read-only transaction.
 */

const SEED_SECOND = 100_000;
const TURN_SPAN = 400;
const HORIZON = 1_000;
const WALK = 300;

const harness = await simulationSuiteHarness({
  suite: "narrative-store.int.test",
  table: "sim_narrative_cuts",
});
const playerFixture = simulationPlayerFixture(harness, "narrative-store-player");

/** One cafe with three zones; player and Mara share the hall, Iris shelves stock. */
interface NarrativeCase {
  worldId: string;
  branchId: string;
  player: string;
  mara: string;
  iris: string;
  locCafe: string;
  zoneCafe: string;
  zoneShop: string;
  zoneAnnex: string;
}

async function seedNarrativeCase(): Promise<NarrativeCase> {
  const worldId = newId();
  const branchId = newId();
  const ids: NarrativeCase = {
    worldId,
    branchId,
    player: newId(),
    mara: newId(),
    iris: newId(),
    locCafe: `${worldId}-loc-cafe`,
    zoneCafe: `${branchId}-zone-cafe`,
    zoneShop: `${branchId}-zone-shop`,
    zoneAnnex: `${branchId}-zone-annex`,
  };
  await seedSimBranch({
    worldId,
    branchId,
    worldTypeId: "e4-3-tests",
    rulesetVersion: "e4-3-test-v1",
    originStorySecond: SEED_SECOND,
    actors: [
      { id: ids.player, name: "Pia" },
      { id: ids.mara, name: "Mara" },
      { id: ids.iris, name: "Iris" },
    ],
    locations: [{ id: ids.locCafe, worldId, kind: "town", defaultAccessPolicy: "public" }],
    zones: [
      { id: ids.zoneCafe, locationId: ids.locCafe, kind: "cafe", privacyPolicy: "public" },
      { id: ids.zoneShop, locationId: ids.locCafe, kind: "shop", privacyPolicy: "public" },
      { id: ids.zoneAnnex, locationId: ids.locCafe, kind: "annex", privacyPolicy: "public" },
    ],
    links: [
      {
        id: `${branchId}-link-cafe-shop`,
        fromZoneId: ids.zoneCafe,
        toZoneId: ids.zoneShop,
        modes: ["walk"],
        minimumDurationSeconds: WALK,
        accessPolicy: "public",
        state: "open",
      },
      {
        id: `${branchId}-link-cafe-annex`,
        fromZoneId: ids.zoneCafe,
        toZoneId: ids.zoneAnnex,
        modes: ["walk"],
        minimumDurationSeconds: WALK,
        accessPolicy: "public",
        state: "open",
      },
    ],
    placements: [
      { actorId: ids.player, locationId: ids.locCafe, zoneId: ids.zoneCafe },
      { actorId: ids.mara, locationId: ids.locCafe, zoneId: ids.zoneCafe },
      { actorId: ids.iris, locationId: ids.locCafe, zoneId: ids.zoneShop },
    ],
  });
  harness.trackWorld(worldId);
  await playerFixture.anchorBranch(branchId);
  return ids;
}

async function openChat(ids: NarrativeCase): Promise<string> {
  const opened = await submitDurableOpenEngagement(
    simCommand({
      branchId: ids.branchId,
      name: "chat",
      type: "open_engagement",
      principal: playerFixture.principal(ids.player),
      payload: { participantIds: [ids.player, ids.mara].sort(), channel: "co_present" },
    }),
    ADMIT_AT_LOCKED_VERSION,
  );
  expectAccepted(opened, "chat open");
  return deriveEngagementId(ids.branchId, `cmd-chat-${ids.branchId}`);
}

function prepare(
  ids: NarrativeCase,
  engagementId: string,
  overrides: Record<string, unknown> = {},
  options: { database?: Db } = {},
) {
  return prepareEngagementTurn(
    {
      branchId: ids.branchId,
      engagementId,
      viewpointActorId: ids.player,
      spanSeconds: TURN_SPAN,
      horizonSeconds: HORIZON,
      workerId: "w-e4-3",
      ...overrides,
    },
    options,
  );
}

function confirm(
  ids: NarrativeCase,
  name: string,
  engagementId: string,
  cutId: string,
  payload: Record<string, unknown>,
) {
  return submitDurableConfirmNarratorResult(
    simCommand({
      branchId: ids.branchId,
      name,
      type: "confirm_narrator_result",
      principal: systemPrincipal,
      payload: { engagementId, cutId, enactedArmedEffectIds: [], softCanonProposals: [], ...payload },
    }),
    ADMIT_AT_LOCKED_VERSION,
  );
}

function nicknameProposal(ids: NarrativeCase, sourceCutId: string) {
  return {
    key: "nickname_for_player",
    value: "stray",
    scope: "relationship",
    subjectIds: [ids.mara, ids.player].sort(),
    confidenceFixedPoint: 9_000,
    sourceCutId,
  };
}

async function tableCounts(branchId: string): Promise<{ events: number; cuts: number }> {
  const events = await db().select().from(simEvents).where(eq(simEvents.branchId, branchId));
  const cuts = await db().select().from(simNarrativeCuts).where(eq(simNarrativeCuts.branchId, branchId));
  return { events: events.length, cuts: cuts.length };
}

interface PreparedStatement {
  execute: (...args: unknown[]) => Promise<unknown>;
}

interface StatementSession {
  prepareQuery: (query: { sql: string }, ...rest: unknown[]) => PreparedStatement;
}

/**
 * Report every statement an executor runs, once it resolves, with its SQL.
 * Drizzle routes each builder and `execute` call through the executor's
 * session `prepareQuery`, so overriding it on a prototype-chained copy
 * observes statements without touching the real client or its connection.
 */
function observeStatements<T extends object>(executor: T, onStatement: (sql: string) => Promise<void>): T {
  const realSession = (executor as unknown as { session: StatementSession }).session;
  const session = Object.create(realSession) as StatementSession;
  session.prepareQuery = (query, ...rest) => {
    const prepared = realSession.prepareQuery(query, ...rest);
    const execute = prepared.execute.bind(prepared);
    prepared.execute = async (...args) => {
      const rows = await execute(...args);
      await onStatement(query.sql);
      return rows;
    };
    return prepared;
  };
  return Object.assign(Object.create(executor) as T, { session });
}

/**
 * A `Db` whose bare statements and read-only transactions report their SQL,
 * so a test can interleave a real command at one exact point of a read
 * sequence. Write transactions pass through untouched.
 */
function snapshotProbe(real: Db, onStatement: (sql: string) => Promise<void>): Db {
  const probed = observeStatements(real, onStatement);
  const transaction: Db["transaction"] = (fn, config) =>
    config?.accessMode === "read only"
      ? real.transaction((tx) => fn(observeStatements(tx, onStatement)), config)
      : real.transaction(fn, config);
  probed.transaction = transaction;
  return probed;
}

describe.runIf(harness.ready)("E4.3 persisted cuts and narrator integration", () => {
  it("persists cuts immutably: retry re-reads the row, rerender creates nothing, tampering fails loudly (ruling 8)", async () => {
    const ids = await seedNarrativeCase();
    const engagementId = await openChat(ids);

    const first = await prepare(ids, engagementId);
    expect(first.cutCreated).toBe(true);
    expect(first.deliberations).toEqual([]);

    // Retry-from-cut: the persisted row IS the render input, bit for bit —
    // and re-reading it twice appends no events, no cuts, no anything.
    const before = await tableCounts(ids.branchId);
    expect(await loadPersistedCut(ids.branchId, first.cut.id)).toEqual(first.cut);
    expect(await loadPersistedCut(ids.branchId, first.cut.id)).toEqual(first.cut);
    expect(await tableCounts(ids.branchId)).toEqual(before);

    // A quiet second turn shares the sequence range but not the story span:
    // it must mint its OWN addressable cut, never collide with the first.
    const second = await prepare(ids, engagementId);
    expect(second.cut.id).not.toBe(first.cut.id);
    expect(second.cutCreated).toBe(true);
    expect(second.cut.fromStorySecond).toBe(first.cut.throughStorySecond);

    // Re-persisting the identical cut is idempotent; a same-id different-hash
    // write is an immutability violation and throws a version diagnostic.
    await expect(persistNarrativeCut(second.cut)).resolves.toEqual({ created: false });
    const tampered = narrativeCutSchema.parse({ ...second.cut, semanticHash: "deadbeef" });
    await expect(persistNarrativeCut(tampered)).rejects.toBeInstanceOf(NarrativeCutVersionError);
  });

  it("confirms by id against the persisted cut, bridges armed disclosures into beliefs, and expires superseded cuts (ruling 9)", async () => {
    const ids = await seedNarrativeCase();
    const engagementId = await openChat(ids);
    const turn = await prepare(ids, engagementId, {
      proposedArmedEffects: [
        {
          effectType: "disclosure_made",
          actorId: ids.mara,
          targetActorIds: [ids.player],
          detail: "Mara admits she is quitting her job.",
          disclosureContent: {
            kind: "claim",
            propositionKey: "quitting_job",
            subjectIds: [ids.mara],
            claimedValue: { quitting: true },
          },
        },
        {
          effectType: "apology_delivered",
          actorId: ids.mara,
          targetActorIds: [ids.player],
          detail: "An apology the render never delivered.",
        },
      ],
    });
    expect(turn.cut.armedEffects).toHaveLength(2);
    const disclosureEffect = turn.cut.armedEffects.find((effect) => effect.effectType === "disclosure_made");
    if (!disclosureEffect) throw new Error("Disclosure effect missing from cut");

    const confirmed = await confirm(ids, "confirm1", engagementId, turn.cut.id, {
      enactedArmedEffectIds: [disclosureEffect.id, "armed-invented-by-the-model"],
    });
    expectAccepted(confirmed, "narrator confirmation");
    expect(confirmed.eventIds).toHaveLength(2);

    // The unknown id was ignored; the unenacted apology expired with its cut.
    const speechRows = await db()
      .select()
      .from(simEvents)
      .where(eq(simEvents.branchId, ids.branchId))
      .orderBy(asc(simEvents.sequence));
    expect(speechRows.filter((row) => row.type === "speech_act_delivered")).toHaveLength(1);
    expect(speechRows.filter((row) => row.type === "disclosure_made")).toHaveLength(1);

    // The bridge landed in the knowledge substrate: the co-present listener
    // now believes what Mara said, at the reported-co-present grade.
    const beliefs = await db()
      .select()
      .from(simBeliefs)
      .where(eq(simBeliefs.branchId, ids.branchId))
      .orderBy(asc(simBeliefs.beliefId));
    expect(beliefs).toHaveLength(1);
    expect(beliefs[0]).toMatchObject({
      holderActorId: ids.player,
      status: "active",
      confidenceFixedPoint: 9_000,
    });

    // The next turn's cut voices that belief back to the speaker —
    // while the confirm's own events, being already-presented material from
    // the previous render, never re-enter a later cut as beats.
    const nextTurn = await prepare(ids, engagementId);
    expect(nextTurn.cut.speakerBeliefs).toHaveLength(1);
    expect(nextTurn.cut.speakerBeliefs[0]).toMatchObject({ propositionKey: "quitting_job" });
    expect(nextTurn.cut.mustEnact).toEqual([]);
    expect(nextTurn.cut.allowedTransitions).toEqual([]);

    // Only the newest cut of an engagement is confirmable (older ones expire).
    const stale = await confirm(ids, "confirm-stale", engagementId, turn.cut.id, {
      enactedArmedEffectIds: [disclosureEffect.id],
    });
    expectRejected(stale, "cut_superseded", "confirming a superseded cut");
    const unknown = await confirm(ids, "confirm-unknown", engagementId, "cut-that-never-was", {
      enactedArmedEffectIds: [disclosureEffect.id],
    });
    expectRejected(unknown, "cut_not_found", "confirming an unknown cut");
  });

  it("records soft canon, auto-promotes on the ruled third distinct cut, licenses it, and demotes only for a storyteller (ruling 14)", async () => {
    const ids = await seedNarrativeCase();
    const engagementId = await openChat(ids);

    const cutIds: string[] = [];
    for (let round = 1; round <= 3; round += 1) {
      const turn = await prepare(ids, engagementId);
      cutIds.push(turn.cut.id);
      const confirmed = await confirm(ids, `canon${round}`, engagementId, turn.cut.id, {
        softCanonProposals: [nicknameProposal(ids, turn.cut.id)],
      });
      expectAccepted(confirmed, `soft-canon round ${round}`);
    }

    const projection = await loadSoftCanonProjection(ids.branchId);
    expect(projection.entries).toHaveLength(1);
    const entry = projection.entries[0];
    if (!entry) throw new Error("Soft canon entry missing");
    // Ruling 14: three distinct committed cuts promoted it, audibly.
    expect(entry.status).toBe("promoted");
    expect(entry.sourceCutIds).toEqual(cutIds);
    const eventRows = await db()
      .select()
      .from(simEvents)
      .where(eq(simEvents.branchId, ids.branchId))
      .orderBy(asc(simEvents.sequence));
    const promoted = eventRows.filter((row) => row.type === "soft_canon_promoted");
    expect(promoted).toHaveLength(1);
    expect(eventRows.filter((row) => row.type === "soft_canon_recorded")).toHaveLength(3);

    // The promoted detail is licensed to the next render as established fact.
    const licensedTurn = await prepare(ids, engagementId);
    const licenses = licensedTurn.cut.creativeLicenses.filter(
      (license) => license.kind === "established_detail",
    );
    expect(licenses).toHaveLength(1);
    expect(licenses[0]?.softCanon).toMatchObject({ entryId: entry.id, value: "stray" });

    // Re-proposing promoted canon records nothing new.
    const duplicate = await confirm(ids, "canon-dup", engagementId, licensedTurn.cut.id, {
      softCanonProposals: [nicknameProposal(ids, licensedTurn.cut.id)],
    });
    expectRejected(duplicate, "nothing_to_record", "re-proposing promoted canon");

    // Fork parity: the child's bounded store rebuilds row for row.
    const { childBranchId } = await forkAtHead({
      parentBranchId: ids.branchId,
      reason: "after the nickname stuck",
    });
    const childProjection = await loadSoftCanonProjection(childBranchId);
    expect(childProjection.entries).toEqual(
      projection.entries.map((parentEntry) => ({ ...parentEntry, branchId: childBranchId })),
    );

    // Demotion is storyteller-only (ruling 4) and never touches history.
    const unauthorized = await submitDurableDemoteSoftCanon(
      simCommand({
        branchId: ids.branchId,
        name: "demote-nope",
        type: "demote_soft_canon",
        principal: systemPrincipal,
        payload: { entryId: entry.id, reason: "not yours to retract" },
      }),
      ADMIT_AT_LOCKED_VERSION,
    );
    expectRejected(unauthorized, "unauthorized_principal", "system demotion");

    const demoted = await submitDurableDemoteSoftCanon(
      simCommand({
        branchId: ids.branchId,
        name: "demote",
        type: "demote_soft_canon",
        principal: gmPrincipal,
        payload: { entryId: entry.id, reason: "the nickname reads as demeaning" },
      }),
      ADMIT_AT_LOCKED_VERSION,
    );
    expectAccepted(demoted, "storyteller demotion");
    const after = await loadSoftCanonProjection(ids.branchId);
    expect(after.entries[0]?.status).toBe("demoted");
    expect(
      (await db().select().from(simEvents).where(eq(simEvents.branchId, ids.branchId))).filter(
        (row) => row.type === "soft_canon_demoted",
      ),
    ).toHaveLength(1);
  });

  it("lets an admitted stub deliberator pick among departure candidates, falling back deterministically when refused", async () => {
    const seedCommitment = async (
      ids: NarrativeCase,
      name: string,
      destinationZoneId: string,
      latestArrival: number,
      noticeLeadSeconds: number,
    ) => {
      const created = await submitDurableCreateCommitment(
        simCommand({
          branchId: ids.branchId,
          name,
          type: "create_commitment",
          principal: npcPrincipal(ids.mara),
          payload: {
            actorId: ids.mara,
            kind: "shift",
            destinationZoneId,
            window: { latestArrival },
            priority: 10,
            flexibility: "firm",
            preparationSeconds: 0,
            reliabilityBufferSeconds: 0,
            noticeLeadSeconds,
            knowledgeSource: { kind: "authored" },
          },
        }),
        ADMIT_AT_LOCKED_VERSION,
      );
      expectAccepted(created, `commitment ${name}`);
    };

    // Case one: an admitted deliberator overrides the earliest-boundary rule.
    const ids = await seedNarrativeCase();
    await seedCommitment(ids, "shift-a", ids.zoneShop, SEED_SECOND + 1_500, 900);
    await seedCommitment(ids, "shift-b", ids.zoneAnnex, SEED_SECOND + 1_600, 1_000);
    const engagementId = await openChat(ids);
    const annexCommitmentId = deriveCommitmentId(ids.branchId, `cmd-shift-b-${ids.branchId}`);
    const chooseAnnex = async () => {
      const rows = await db()
        .select()
        .from(simTemporalPressures)
        .where(eq(simTemporalPressures.branchId, ids.branchId));
      const annex = rows.find((row) => row.sourceCommitmentId === annexCommitmentId);
      return { chosenCandidateId: annex?.pressureId ?? "missing", rationaleSummary: "annex pays double" };
    };
    // E6.1: no caller-supplied LOD — an unassigned actor reads the registry
    // default (deliberator), so admission proceeds without a ledger row.
    const turn = await prepare(ids, engagementId, {
      deliberation: {
        scoreGapThresholdFixedPoint: 10_000,
        modelBudgetRemaining: 1,
        deliberate: chooseAnnex,
      },
    });
    expect(turn.deliberations).toHaveLength(1);
    expect(turn.deliberations[0]?.outcome).toMatchObject({
      usedFallback: false,
      rationaleSummary: "annex pays double",
    });
    expect(turn.departures).toHaveLength(1);
    expect(turn.departures[0]?.destinationZoneId).toBe(ids.zoneAnnex);
    expect(turn.departures[0]?.result).toBe("accepted");

    // Case two: a too-low inference LOD never calls the model and the
    // deterministic earliest-boundary policy stands. E6.1: the LOD now comes
    // from the actor's real ledger row — assign small_model through the
    // command, then prepare the turn.
    const fallbackIds = await seedNarrativeCase();
    await seedCommitment(fallbackIds, "shift-a", fallbackIds.zoneShop, SEED_SECOND + 1_500, 900);
    await seedCommitment(fallbackIds, "shift-b", fallbackIds.zoneAnnex, SEED_SECOND + 1_600, 1_000);
    const assigned = await submitDurableAssignActorLod(
      simCommand({
        branchId: fallbackIds.branchId,
        name: "lod-small",
        type: "assign_actor_lod",
        principal: gmPrincipal,
        payload: { actorId: fallbackIds.mara, simulationLod: "exact", inferenceLod: "small_model" },
      }),
      ADMIT_AT_LOCKED_VERSION,
    );
    expectAccepted(assigned, "LOD assignment");
    const fallbackEngagementId = await openChat(fallbackIds);
    let asked = 0;
    const fallbackTurn = await prepare(fallbackIds, fallbackEngagementId, {
      deliberation: {
        scoreGapThresholdFixedPoint: 10_000,
        modelBudgetRemaining: 1,
        deliberate: () => {
          asked += 1;
          return Promise.resolve({ chosenCandidateId: "never-used" });
        },
      },
    });
    expect(asked).toBe(0);
    expect(fallbackTurn.deliberations[0]?.outcome).toMatchObject({
      usedFallback: true,
      admissionReasonCode: "lod_too_low",
    });
    expect(fallbackTurn.departures[0]?.destinationZoneId).toBe(fallbackIds.zoneShop);
  });

  it("assembles every cut input from one committed snapshot: a command landing mid-assembly is wholly before or wholly after the cut, never across it", async () => {
    const ids = await seedNarrativeCase();
    const engagementId = await openChat(ids);

    // The moment the cut's head read resolves — the snapshot's first
    // statement, before its event, space, observation, and body reads — Mara
    // walks off to the annex on the bare db: the departure appends events,
    // flips her locus to in_transit, interrupts the chat, and bumps the
    // version. Falsified against the old assembler, whose separate reads let
    // the cut claim the pre-departure version while carrying the departure's
    // own events and post-departure loci.
    let departure: { branchVersion: number; firstSequence: number; eventIds: string[] } | undefined;
    const database = snapshotProbe(db(), async (sql) => {
      if (departure || !(sql.includes('"sim_branches"') && sql.includes('"sim_worlds"'))) return;
      const moved = await submitDurableMoveActor(
        simCommand({
          branchId: ids.branchId,
          name: "mid-cut-departure",
          type: "move_actor",
          principal: npcPrincipal(ids.mara),
          payload: { actorId: ids.mara, destinationZoneId: ids.zoneAnnex, travelMode: "walk" },
        }),
        ADMIT_AT_LOCKED_VERSION,
      );
      expectAccepted(moved, "mid-assembly departure");
      departure = moved;
    });

    const turn = await prepare(ids, engagementId, {}, { database });
    if (!departure) throw new Error("The cut assembler never read the branch head");

    // Wholly before: version, range, story time, loci, and every compiled
    // fact describe the branch as it stood when the head was read.
    expect(turn.cut.branchVersion).toBe(departure.branchVersion - 1);
    expect(turn.cut.throughSequence).toBe(departure.firstSequence - 1);
    expect(turn.cut.throughStorySecond).toBe(turn.advance.storySecond);
    expect(turn.cut.currentLoci).toEqual(
      [ids.mara, ids.player].sort().map((actorId) => ({ actorId, kind: "at", zoneId: ids.zoneCafe })),
    );
    const serialized = JSON.stringify(turn.cut);
    for (const eventId of departure.eventIds) expect(serialized).not.toContain(eventId);

    // The same reads on the bare db now show the departure, so the cut's
    // pre-departure picture is the snapshot's doing, not a quiet branch.
    const [head] = await db()
      .select({ version: simBranches.version })
      .from(simBranches)
      .where(eq(simBranches.id, ids.branchId));
    expect(head?.version).toBe(departure.branchVersion);
    const space = await readDurableSpaceBranch(ids.branchId);
    expect(space.loci.find((locus) => locus.actorId === ids.mara)?.kind).toBe("in_transit");
    const eventRows = await db()
      .select({ id: simEvents.id })
      .from(simEvents)
      .where(and(eq(simEvents.branchId, ids.branchId), gt(simEvents.sequence, turn.cut.throughSequence)));
    expect(eventRows.map((row) => row.id)).toEqual(expect.arrayContaining(departure.eventIds));
    expect(await loadPersistedCut(ids.branchId, turn.cut.id)).toEqual(turn.cut);
  });
});
