import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { buildVitestArgs, EVIDENCE_VERSION, INTEGRATION_DATABASE_NAME } from "./ci-integration.mjs";
import { integrationCensus, inventoryHash, POLICY_VERSION } from "./integration-policy.mjs";
import {
  authoritativeAttemptsFromJobs,
  loadEvidence,
  renderSummary,
  verifyIntegrationEvidence,
  type EvidenceBatch,
  type VerificationResult,
} from "./verify-integration-results.mjs";

/**
 * A synthetic inventory across two shards is the accepted baseline.
 * Each rejection case changes one verification input.
 */

const ROOT = "/home/runner/work/vesper/vesper";
const SHA = "a".repeat(40);
const RUN_ID = "4242";
const A = "apps/web/src/a.int.test.ts";
const B = "apps/web/src/b.int.test.ts";
const C = "apps/web/src/c.int.test.ts";
const D = "scripts/d.int.test.ts";
const E = "apps/web/src/e.int.test.ts";
const PURE = "apps/web/src/x.test.ts";
const TRACKED = [A, B, C, D, E, PURE, "docs/testing.md"];

type Plans = [string[], string[]];

const DEFAULT_PLANS: Plans = [[A, C], [B, D, E]];

interface Envelope {
  shard: { index: number; count: number };
  root: string;
  checkout: { sha: string; prHead: string | null; prBase: string | null };
  run: { id: string; attempt: number; job: string };
  policy: { version: number; hash: string };
  universe: { files: string[]; hash: string };
  inventory: { files: string[]; hash: string };
  planned: string[];
  database: { name: string; host: string };
  environment: { requireIntegrationDb: boolean };
  argv: string[];
  setup: { status: string; steps: unknown[]; problems: string[] };
  execution: { status: string; exitCode: number | null; signal: string | null; durationMs: number; report: string | null };
  [key: string]: unknown;
}

interface CaseResult {
  fullName: string;
  status: string;
  meta: Record<string, unknown>;
}

interface FileResult {
  name: string;
  status: string;
  message: string;
  assertionResults: CaseResult[];
}

interface Report {
  success: boolean;
  testResults: FileResult[];
}

interface Batch extends EvidenceBatch {
  envelope: Envelope;
  report: Report | null;
}

function attestation(file: string) {
  return {
    vesperIntegration: {
      file,
      strictDatabase: true,
      fakeProviders: true,
    },
  };
}

function fileResult(file: string): FileResult {
  return {
    name: `${ROOT}/${file}`,
    status: "passed",
    message: "",
    assertionResults: [{ fullName: `${file} holds`, status: "passed", meta: attestation(file) }],
  };
}

function makeCensus(tracked = TRACKED) {
  return integrationCensus(tracked);
}

function makeBatch(
  census: ReturnType<typeof makeCensus>,
  index: number,
  planned: string[],
  attempt = 1,
): Batch {
  const inventory = census.universe;
  const empty = planned.length === 0;
  const shard = { index, count: 2 };
  return {
    artifact: `integration-evidence-shard-${index}-of-2-attempt-${attempt}`,
    envelopeError: null,
    reportError: null,
    envelope: {
      schema: "vesper.integration-evidence",
      version: EVIDENCE_VERSION,
      shard,
      root: ROOT,
      checkout: { sha: SHA, prHead: null, prBase: null },
      run: { id: RUN_ID, attempt, job: "integration" },
      policy: { version: POLICY_VERSION, hash: census.policyHash },
      universe: { files: census.universe, hash: inventoryHash(census.universe) },
      inventory: { files: inventory, hash: inventoryHash(inventory) },
      planned,
      database: { name: INTEGRATION_DATABASE_NAME, host: "localhost:5435" },
      environment: { requireIntegrationDb: true },
      argv: empty
        ? []
        : [
            "pnpm",
            ...buildVitestArgs({
              shard,
              reportFile: `${ROOT}/integration-evidence/report.json`,
              passWithNoTests: inventory.length < shard.count,
            }),
          ],
      setup: { status: "ok", steps: [], problems: [] },
      execution: empty
        ? { status: "no-work", exitCode: null, signal: null, durationMs: 0, report: null }
        : { status: "passed", exitCode: 0, signal: null, durationMs: 1_000, report: "report.json" },
    },
    report: empty ? null : { success: true, testResults: planned.map(fileResult) },
  };
}

function baseline(plans: Plans = DEFAULT_PLANS, census = makeCensus()): Batch[] {
  return plans.map((planned, offset) => makeBatch(census, offset + 1, planned));
}

function find(batches: Batch[], index: number): Batch {
  const batch = batches.find((entry) => entry.envelope.shard.index === index);
  if (batch === undefined) throw new Error(`no shard ${index} batch in the fixture`);
  return batch;
}

function reportOf(batch: Batch): Report {
  if (batch.report === null) throw new Error("the fixture batch has no report");
  return batch.report;
}

function firstFile(batch: Batch): FileResult {
  const result = reportOf(batch).testResults[0];
  if (result === undefined) throw new Error("the fixture report is empty");
  return result;
}

interface VerifyOptions {
  census?: ReturnType<typeof makeCensus>;
  attempts?: Map<number, number> | null;
  runAttempt?: number;
  shardCount?: number;
  prHead?: string | null;
}

function verify(batches: Batch[], options: VerifyOptions = {}): VerificationResult {
  return verifyIntegrationEvidence({
    batches,
    census: options.census ?? makeCensus(),
    identity: { sha: SHA, runId: RUN_ID, runAttempt: options.runAttempt ?? 1, prHead: options.prHead ?? null, prBase: null },
    shardCount: options.shardCount ?? 2,
    authoritativeAttempts: options.attempts === undefined ? new Map([[1, 1], [2, 1]]) : options.attempts,
  });
}

describe("accepted evidence", () => {
  it("accepts one clean batch per shard", () => {
    const result = verify(baseline());
    expect(result.problems).toEqual([]);
    expect(result.ok).toBe(true);
    expect(result.summary).toMatchObject({ universe: 5, executedFiles: 5 });
  });

  it("accepts a planned-empty shard when the other shard covers the inventory", () => {
    const census = makeCensus([A, PURE]);
    const result = verify(baseline([[A], []], census), { census });
    expect(result.problems).toEqual([]);
  });

  it("takes the rerun attempt of a shard and ignores the attempt it superseded", () => {
    const census = makeCensus();
    const batches = baseline();
    const failed = find(batches, 2);
    failed.envelope.execution = { ...failed.envelope.execution, status: "failed", exitCode: 1 };
    batches.push(makeBatch(census, 2, [B, D, E], 2));
    const result = verify(batches, { attempts: new Map([[1, 1], [2, 2]]), runAttempt: 2 });
    expect(result.problems).toEqual([]);
  });
});

describe("rejected evidence", () => {
  const rows: [string, (batches: Batch[]) => void, RegExp, VerifyOptions?][] = [
    [
      "duplicate shards (one file planned and executed by both shards)",
      (batches) => {
        const second = find(batches, 2);
        second.envelope.planned = [A, B, D, E];
        reportOf(second).testResults.push(fileResult(A));
      },
      /planned in 2 shards[\s\S]*executed 2 times across the integration gate/,
    ],
    [
      "two batches for the same shard and attempt",
      (batches) => {
        batches.push(structuredClone(find(batches, 1)));
      },
      /2 integration batches for shard 1\/2 at attempt 1/,
    ],
    [
      "a missing report",
      (batches) => {
        const batch = find(batches, 1);
        batch.report = null;
        batch.reportError = "missing report.json";
      },
      /report missing report\.json/,
    ],
    [
      "a malformed or truncated envelope",
      (batches) => {
        const batch = find(batches, 1);
        batch.envelopeError = "unreadable or malformed JSON (Unexpected end of JSON input)";
      },
      /malformed JSON[\s\S]*missing integration batch for shard 1\/2/,
    ],
    [
      "a truncated report",
      (batches) => {
        const batch = find(batches, 2);
        batch.report = null;
        batch.reportError = "unreadable or malformed JSON (Unterminated string in JSON)";
      },
      /report unreadable or malformed JSON/,
    ],
    [
      "evidence from another checkout",
      (batches) => {
        find(batches, 1).envelope.checkout.sha = "b".repeat(40);
      },
      /stale evidence/,
    ],
    [
      "evidence from another policy",
      (batches) => {
        find(batches, 1).envelope.policy.hash = "0".repeat(64);
      },
      /ran under policy/,
    ],
    [
      "an older attempt standing in for a newer, failed or unfinished rerun",
      () => undefined,
      /missing integration batch for shard 2\/2 from attempt 2/,
      { attempts: new Map([[1, 1], [2, 2]]), runAttempt: 2 },
    ],
    [
      "a pure app-project file in an integration report",
      (batches) => {
        reportOf(find(batches, 1)).testResults.push(fileResult(PURE));
      },
      /executed unplanned file apps\/web\/src\/x\.test\.ts \(a pure app-project file\)/,
    ],
    [
      "an all-skipped file",
      (batches) => {
        const file = firstFile(find(batches, 1));
        file.assertionResults = [{ fullName: "skipped", status: "skipped", meta: {} }];
      },
      /not allowed in the required gate[\s\S]*executed no passing case/,
    ],
    [
      "an unapproved skipped case beside passing ones",
      (batches) => {
        firstFile(find(batches, 1)).assertionResults.push({ fullName: "later", status: "skipped", meta: {} });
      },
      /later ended "skipped"/,
    ],
    [
      "a todo case",
      (batches) => {
        firstFile(find(batches, 1)).assertionResults.push({ fullName: "someday", status: "todo", meta: {} });
      },
      /someday ended "todo"/,
    ],
    [
      "a failed case",
      (batches) => {
        const batch = find(batches, 2);
        const file = firstFile(batch);
        file.status = "failed";
        file.assertionResults = [{ fullName: "breaks", status: "failed", meta: attestation(B) }];
        reportOf(batch).success = false;
      },
      /breaks failed[\s\S]*did not pass[\s\S]*does not record success/,
    ],
    [
      "a file that failed at collection",
      (batches) => {
        const file = firstFile(find(batches, 1));
        file.status = "failed";
        file.message = "Error: [integration] the fake-provider setup did not run";
        file.assertionResults = [];
      },
      /did not pass \("failed"\): Error: \[integration\][\s\S]*executed no passing case/,
    ],
    [
      "a broken setup",
      (batches) => {
        const batch = find(batches, 1);
        batch.envelope.setup = { status: "failed", steps: [], problems: ["migrate from zero failed for vesper_ci_integration"] };
      },
      /setup failed — migrate from zero failed/,
    ],
    [
      "a failed execution",
      (batches) => {
        find(batches, 1).envelope.execution.status = "failed";
        find(batches, 1).envelope.execution.exitCode = 1;
      },
      /execution failed \(exit 1/,
    ],
    [
      "a timed-out or cancelled execution",
      (batches) => {
        const execution = find(batches, 2).envelope.execution;
        Object.assign(execution, { status: "failed", exitCode: null, signal: "SIGTERM" });
      },
      /signal "SIGTERM"/,
    ],
    [
      "a missing batch",
      (batches) => {
        batches.splice(batches.indexOf(find(batches, 2)), 1);
      },
      /missing integration batch for shard 2\/2 from attempt 1/,
    ],
    [
      "an accidental zero collection",
      (batches) => {
        reportOf(find(batches, 1)).testResults = [];
      },
      /planned apps\/web\/src\/a\.int\.test\.ts but it never executed/,
    ],
    [
      "a planned-empty shard that recorded a run instead of no-work",
      (batches) => {
        const batch = find(batches, 2);
        batch.envelope.planned = [];
      },
      /planned no files but recorded execution "passed" instead of no-work/,
    ],
    [
      "a nonempty shard that recorded no-work",
      (batches) => {
        Object.assign(find(batches, 1).envelope.execution, { status: "no-work", report: null });
      },
      /planned 2 file\(s\) but recorded no-work/,
    ],
    [
      "a Vitest inventory missing a tracked suite",
      (batches) => {
        const batch = find(batches, 1);
        batch.envelope.inventory.files = [A, B, C, D];
      },
      /Vitest inventory differs from the tracked one \(missing apps\/web\/src\/e\.int\.test\.ts/,
    ],
    [
      "a case with no worker attestation",
      (batches) => {
        const file = firstFile(find(batches, 1));
        file.assertionResults = [{ fullName: "bare", status: "passed", meta: {} }];
      },
      /bare carries no worker attestation/,
    ],
    [
      "a case with live providers",
      (batches) => {
        const file = firstFile(find(batches, 2));
        const meta = attestation(B);
        meta.vesperIntegration.fakeProviders = false;
        file.assertionResults = [{ fullName: "live", status: "passed", meta }];
      },
      /live attests fakeProviders=false, expected true/,
    ],
    [
      "a batch without strict database probes",
      (batches) => {
        find(batches, 1).envelope.environment.requireIntegrationDb = false;
      },
      /recorded environment did not require strict database probes/,
    ],
    [
      "an argv with the -- separator",
      (batches) => {
        const argv = find(batches, 1).envelope.argv;
        argv.splice(3, 0, "--");
      },
      /bare -- separator/,
    ],
    [
      "an argv without the integration project",
      (batches) => {
        const envelope = find(batches, 2).envelope;
        envelope.argv = envelope.argv.filter((arg) => arg !== "--project=app-int");
      },
      /differs from the launcher's construction/,
    ],
    ["no way to tell which attempt is authoritative", () => undefined, /refusing to guess/, { attempts: null }],
    [
      "no evidence at all",
      (batches) => {
        batches.splice(0);
      },
      /no integration evidence was downloaded/,
    ],
    [
      "a misplaced integration suite in the census",
      () => undefined,
      /policy: integration-looking file outside the application roots/,
      { census: makeCensus([...TRACKED, "misplaced.int.test.ts"]) },
    ],
    [
      "a batch that discovered a different universe",
      (batches) => {
        find(batches, 1).envelope.universe.files = [A, B, C, E];
      },
      /discovered universe differs from the tracked one \(missing 1, unexpected 0\)/,
    ],
    [
      "evidence from another run",
      (batches) => {
        find(batches, 1).envelope.run.id = "999";
      },
      /evidence belongs to run 999/,
    ],
    [
      "a disagreeing shard count",
      () => undefined,
      /GitHub reports no execution of integration shard 3\/3[\s\S]*shard count 2, expected 3/,
      { shardCount: 3 },
    ],
    [
      "an artifact name that disagrees with its envelope",
      (batches) => {
        find(batches, 1).artifact = "integration-evidence-shard-2-of-2-attempt-1";
      },
      /artifact name does not match/,
    ],
    [
      "an attempt from the future",
      (batches) => {
        const batch = find(batches, 1);
        batch.envelope.run.attempt = 3;
        batch.artifact = "integration-evidence-shard-1-of-2-attempt-3";
      },
      /claims attempt 3, after this verification's attempt 1/,
    ],
    ["evidence for another pull request head", () => undefined, /pull request head\/base differ/, { prHead: "c".repeat(40) }],
    [
      "a report entry outside the checkout",
      (batches) => {
        firstFile(find(batches, 1)).name = `/elsewhere/${A}`;
      },
      /is outside the checkout/,
    ],
    [
      "a batch on the wrong database",
      (batches) => {
        find(batches, 2).envelope.database.name = "vesper_dev";
      },
      /did not run against its own vesper_ci_integration database/,
    ],
    [
      "a report that does not record success",
      (batches) => {
        reportOf(find(batches, 1)).success = false;
      },
      /does not record success/,
    ],
  ];

  it.each(rows)("rejects %s", (_label, mutate, problem, options) => {
    const batches = baseline();
    mutate(batches);
    const result = verify(batches, options);
    expect(result.ok).toBe(false);
    expect(result.problems.join("\n")).toMatch(problem);
  });
});

describe("authoritative attempts", () => {
  it("takes each shard's latest execution and ignores other jobs and shard counts", () => {
    const attempts = authoritativeAttemptsFromJobs(
      [
        { id: 1, name: "integration (1/2)", run_attempt: 1 },
        { id: 2, name: "integration (2/2)", run_attempt: 1 },
        { id: 3, name: "integration (2/2)", run_attempt: 2 },
        { id: 3, name: "integration (2/2)", run_attempt: 2 },
        { id: 4, name: "verify", run_attempt: 2 },
        { id: 5, name: "integration (1/3)", run_attempt: 5 },
      ],
      2,
    );
    expect([...attempts.entries()].sort()).toEqual([
      [1, 1],
      [2, 2],
    ]);
  });

  it("counts a job carried into a rerun under the attempt that actually executed it", () => {
    // The job listing GitHub returned for run 36070936379 after re-running only
    // `integration (2/2)`: the untouched shard 1 reappears under attempt 2 with a
    // new id but its attempt-1 timing, and must not demand attempt-2 evidence.
    const attempts = authoritativeAttemptsFromJobs(
      [
        { id: 107871544485, name: "integration (1/2)", run_attempt: 1, started_at: "2026-09-24T23:05:37Z", completed_at: "2026-09-24T23:09:42Z" },
        { id: 107871544559, name: "integration (2/2)", run_attempt: 1, started_at: "2026-09-24T23:05:37Z", completed_at: "2026-09-24T23:08:53Z" },
        { id: 107872916875, name: "integration (2/2)", run_attempt: 2, started_at: "2026-09-24T23:10:35Z", completed_at: "2026-09-24T23:13:56Z" },
        { id: 107872918578, name: "integration (1/2)", run_attempt: 2, started_at: "2026-09-24T23:05:37Z", completed_at: "2026-09-24T23:09:42Z" },
        { id: 107873816362, name: "verify", run_attempt: 2, started_at: "2026-09-24T23:14:00Z", completed_at: "2026-09-24T23:14:10Z" },
      ],
      2,
    );
    expect([...attempts.entries()].sort()).toEqual([
      [1, 1],
      [2, 2],
    ]);
  });

  it("treats a rerun record with no start time as its own execution", () => {
    const attempts = authoritativeAttemptsFromJobs(
      [
        { id: 1, name: "integration (1/2)", run_attempt: 1, started_at: "2026-09-24T23:05:37Z", completed_at: "2026-09-24T23:09:42Z" },
        { id: 2, name: "integration (1/2)", run_attempt: 2, started_at: null, completed_at: null },
      ],
      2,
    );
    expect(attempts.get(1)).toBe(2);
  });
});

describe("loading downloaded artifacts", () => {
  let dir = "";
  afterEach(() => {
    if (dir !== "") rmSync(dir, { recursive: true, force: true });
  });

  it("marks a truncated envelope and a report path that escapes its batch", () => {
    dir = mkdtempSync(path.join(tmpdir(), "vesper-evidence-"));
    const first = "integration-evidence-shard-1-of-2-attempt-1";
    const second = "integration-evidence-shard-2-of-2-attempt-1";
    mkdirSync(path.join(dir, first));
    mkdirSync(path.join(dir, second));
    writeFileSync(path.join(dir, first, "envelope.json"), '{"schema": "vesper.integ');
    writeFileSync(path.join(dir, second, "envelope.json"), JSON.stringify({ execution: { report: "../report.json" } }));
    const batches = loadEvidence(dir);
    expect(batches.map((batch) => [batch.artifact, batch.envelopeError === null, batch.reportError])).toEqual([
      [first, false, null],
      [second, true, 'report path "../report.json" is not a plain file name'],
    ]);
  });
});

describe("summary", () => {
  it("renders the batch table and lists problems when incomplete", () => {
    const batches = baseline();
    batches.splice(batches.indexOf(find(batches, 2)), 1);
    const summary = renderSummary(verify(batches));
    expect(summary).toContain("| Shard | Attempt | Planned | Executed | Passed | Failed | Skipped | Status | Duration | Evidence |");
    expect(summary).toContain("**Incomplete or failing**");
    expect(summary).toMatch(/- missing integration batch for shard 2\/2/);
  });
});
