import { describe, expect, it } from "vitest";
import { newId } from "@/lib/ids";
import {
  branchFootprint,
  commandAuthzFixture,
  expectAccepted,
  expectRejected,
  simCommand,
  simulationSuiteHarness,
  type CommandAuthzCase,
} from "@/server/test-support";
import { SIM_COMMAND_DENIED } from "./command-authz";
import { submitDurableCreateCohort } from "./cohort-store";
import { submitDurableMoveActor } from "./space-store";

/**
 * The durable command layer proves ownership itself.
 *
 * The seam is exercised DIRECTLY (no route, no `requireSimChat`): a player
 * principal must resolve exactly one chat anchor and match its owner. Unanchored
 * branches remain usable by engine-internal principals, never by a player claim.
 * Both command shells are covered: the shared `runSimulationCommand` (via
 * `submitDurableCreateCohort`) and space-store's older inlined copy (via
 * `submitDurableMoveActor`).
 *
 * The account and chat-anchor fixtures are real rows read by the production
 * authorization seam. The claimed principal id stays a parameter because it is
 * the subject of each case.
 */

const harness = await simulationSuiteHarness({
  suite: "command-authz.int.test",
  table: "sim_physical_loci",
});
const ready = harness.ready;
const {
  accounts,
  seedUnanchoredCase,
  seedAnchoredCase,
  anchorChat,
  claimedPlayer,
  moveCommand,
  branchCounters,
  wroteNothingBaseline,
  expectWroteNothing,
  warnScopes,
} = commandAuthzFixture(harness, "cmd-authz");

function systemMoveCommand(ids: CommandAuthzCase, key: string) {
  return {
    ...moveCommand(ids, "sim-provisioner", key),
    principal: { kind: "system" as const, principalId: "sim-provisioner", controlledActorIds: [ids.actorId] },
  };
}

function cohortCommand(ids: CommandAuthzCase, principalId: string, key: string) {
  return simCommand({
    branchId: ids.branchId,
    name: `cohort-${key}`,
    type: "create_cohort",
    principal: claimedPlayer(ids, principalId),
    payload: {
      cohort: {
        id: newId(),
        name: "cafe regulars",
        population: 40,
        presenceWindows: [
          { zoneId: ids.zoneB, startMinuteOfDay: 480, endMinuteOfDay: 1_080, shareFixedPoint: 8_000 },
        ],
        registryVersion: "cohort-v1",
      },
    },
  });
}

describe.runIf(ready)("durable command ownership", () => {
  it("admits the owning account's player principal", async () => {
    const ids = await seedAnchoredCase(accounts.ownerA);
    const result = await submitDurableMoveActor(moveCommand(ids, accounts.ownerA, "owner"));
    expectAccepted(result, "the owning account's move on its own anchored branch");
    expect(await branchFootprint(ids.branchId)).toMatchObject({ sim_commands: 1 });
    expect(await branchCounters(ids.branchId)).toMatchObject({ version: 1 });
  });

  it("refuses another account's player principal, and writes NOTHING", async () => {
    const ids = await seedAnchoredCase(accounts.ownerA);
    const before = await wroteNothingBaseline(ids.branchId);
    let result: Awaited<ReturnType<typeof submitDurableMoveActor>> | undefined;
    const scopes = await warnScopes(async () => {
      result = await submitDurableMoveActor(moveCommand(ids, accounts.ownerB, "stranger"));
    });
    expect(result).toMatchObject({ status: "rejected", code: "branch_mismatch" });
    expect(scopes).toContain(SIM_COMMAND_DENIED);
    await expectWroteNothing(ids.branchId, before);
  });

  it("refuses a principal id that belongs to no account at all", async () => {
    const ids = await seedAnchoredCase(accounts.ownerA);
    const before = await wroteNothingBaseline(ids.branchId);
    let result: Awaited<ReturnType<typeof submitDurableMoveActor>> | undefined;
    const scopes = await warnScopes(async () => {
      result = await submitDurableMoveActor(moveCommand(ids, `ghost-${newId()}`, "ghost"));
    });
    expect(result).toMatchObject({ status: "rejected", code: "branch_mismatch" });
    expect(scopes).toContain(SIM_COMMAND_DENIED);
    await expectWroteNothing(ids.branchId, before);
  });

  it("fails closed when two accounts' chats cross-link the same branch", async () => {
    const ids = await seedAnchoredCase(accounts.ownerA);
    await anchorChat(ids.branchId, accounts.ownerB);
    const before = await wroteNothingBaseline(ids.branchId);
    let result: Awaited<ReturnType<typeof submitDurableMoveActor>> | undefined;
    const scopes = await warnScopes(async () => {
      result = await submitDurableMoveActor(moveCommand(ids, accounts.ownerA, "ambiguous"));
    });
    expect(result).toMatchObject({ status: "rejected", code: "branch_mismatch" });
    expect(scopes).toContain(SIM_COMMAND_DENIED);
    await expectWroteNothing(ids.branchId, before);
  });

  it("refuses a PLAYER principal on an unanchored branch, and writes NOTHING", async () => {
    const ids = await seedUnanchoredCase();
    const before = await wroteNothingBaseline(ids.branchId);
    let result: Awaited<ReturnType<typeof submitDurableMoveActor>> | undefined;
    const scopes = await warnScopes(async () => {
      result = await submitDurableMoveActor(moveCommand(ids, accounts.ownerA, "unanchored-player"));
    });
    expect(result).toMatchObject({ status: "rejected", code: "branch_mismatch" });
    expect(scopes).toContain(SIM_COMMAND_DENIED);
    await expectWroteNothing(ids.branchId, before);
  });

  it("refuses a player principal whose id names NO account on an UNANCHORED branch, and writes NOTHING", async () => {
    const ids = await seedUnanchoredCase();
    const before = await wroteNothingBaseline(ids.branchId);
    let result: Awaited<ReturnType<typeof submitDurableMoveActor>> | undefined;
    const scopes = await warnScopes(async () => {
      result = await submitDurableMoveActor(moveCommand(ids, `ghost-${newId()}`, "unanchored-ghost"));
    });
    expect(result).toMatchObject({ status: "rejected", code: "branch_mismatch" });
    expect(scopes).toContain(SIM_COMMAND_DENIED);
    await expectWroteNothing(ids.branchId, before);
  });

  it("still admits an unanchored branch for an engine-internal principal", async () => {
    const ids = await seedUnanchoredCase();
    const result = await submitDurableMoveActor(systemMoveCommand(ids, "unanchored-system"));
    expectAccepted(result, "an engine-internal system move on an unanchored branch");
  });

  it("guards the SHARED runner too, above its command-ledger insert", async () => {
    const ids = await seedAnchoredCase(accounts.ownerA);
    const owned = await submitDurableCreateCohort(cohortCommand(ids, accounts.ownerA, "owner"));
    expectRejected(owned, "unauthorized_principal", "a player principal authoring a cohort");
    const afterOwner = await wroteNothingBaseline(ids.branchId);
    expect(afterOwner.footprint).toMatchObject({ sim_commands: 1 });

    let stranger: Awaited<ReturnType<typeof submitDurableCreateCohort>> | undefined;
    const scopes = await warnScopes(async () => {
      stranger = await submitDurableCreateCohort(cohortCommand(ids, accounts.ownerB, "stranger"));
    });
    expect(stranger).toMatchObject({ status: "rejected", code: "branch_mismatch" });
    expect(scopes).toContain(SIM_COMMAND_DENIED);
    await expectWroteNothing(ids.branchId, afterOwner);
  });
});
