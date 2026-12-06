import { randomUUID } from "node:crypto";
import { and, eq, isNotNull, isNull, lt, or } from "drizzle-orm";
import type { RunpodStart, RunpodStatus } from "@/contracts/images/runpod";
import { db, runpodWorkerLease } from "@/server/db";
import {
  findPod, getPod, provision, RunpodError, runpodConfig, terminate, workerFetch, workerStatus,
  type Pod, type RunpodConfig,
} from "./provider";

const key = 1;
const podVisibilityGraceMs = 90_000;
// Includes Runpod placement and private image download/extraction, not just
// ComfyUI bootstrap. The in-container watchdog bounds bootstrap separately.
const workerBootMs = 15 * 60_000;
const confirmRetryMs = 75_000;
const lease = runpodWorkerLease;
type Lease = typeof lease.$inferSelect;
type Active = { config: RunpodConfig; pod: Pod; row: Lease };
type Snapshot = { status: RunpodStatus; active?: Active; unapplied?: boolean };

function status(phase: RunpodStatus["phase"], message?: string): Snapshot {
  return { status: { phase, message, job: null } };
}

function off(config: RunpodConfig): Snapshot {
  return { status: { phase: "off", job: null, startAvailable: config.sessionConfigured,
    ...(config.sessionConfigured ? {} : { message: "Configure the pinned session worker image before starting a GPU." }) } };
}

function leaseIs(row: Lease) {
  return and(eq(lease.id, key), eq(lease.name, row.name),
    row.podId ? eq(lease.podId, row.podId) : isNull(lease.podId));
}

async function drop(row: Lease) {
  // Exact lease identity; stale status reads cannot clear a subsequent worker.
  await db().delete(lease).where(leaseIs(row));
}

async function remember(name: string, podId: string) {
  await db().update(lease).set({ podId }).where(and(eq(lease.id, key), eq(lease.name, name), isNull(lease.podId)));
}

function forceAvailable(active: Active) {
  return active.row.readyAt && /^vesper-d485-[a-f0-9-]{36}$/.test(active.row.name)
    ? { forceStopLease: active.row.name } : {};
}

async function markReady(active: Active) {
  const [row] = await db().update(lease).set({ readyAt: new Date() })
    .where(and(leaseIs(active.row), isNull(lease.readyAt), isNull(lease.terminationRequestedAt))).returning();
  if (row) return true;
  // Another observer may already have proved readiness. A concurrent startup
  // cancel wins only while unready and blocks render admission from that point.
  const [current] = await db().select({ readyAt: lease.readyAt }).from(lease)
    .where(and(leaseIs(active.row), isNull(lease.terminationRequestedAt)));
  return Boolean(current?.readyAt);
}

async function claimTermination(active: Active, force: boolean) {
  const [row] = await db().update(lease).set({ terminationRequestedAt: new Date() })
    .where(and(leaseIs(active.row), isNull(lease.terminationRequestedAt),
      force ? isNotNull(lease.readyAt) : isNull(lease.readyAt))).returning();
  return row;
}

async function terminateConfirmed(active: Active) {
  const now = new Date();
  const [attempt] = await db().update(lease).set({ lastTerminationAttemptAt: now })
    .where(and(leaseIs(active.row), isNotNull(lease.terminationRequestedAt),
      or(isNull(lease.lastTerminationAttemptAt), lt(lease.lastTerminationAttemptAt, new Date(+now - confirmRetryMs)))))
    .returning({ id: lease.id });
  if (!attempt) return;
  const verified = await getPod(active.config, active.pod.id);
  if (verified && verified.name !== active.row.name) {
    throw new RunpodError("pod_identity_changed", "Worker identity changed. Check the Runpod console.");
  }
  if (!verified || verified.status === "TERMINATED") {
    await drop(active.row);
    return;
  }
  await terminate(active.config, verified);
  const settled = await getPod(active.config, verified.id);
  if (!settled || (settled.name === active.row.name && settled.status === "TERMINATED")) await drop(active.row);
}

async function inspect(config: RunpodConfig): Promise<Snapshot> {
  const [row] = await db().select().from(lease).where(eq(lease.id, key));
  if (!row) return off(config);
  if (!/^vesper-d485-[a-z0-9-]+$/.test(row.name)) return { ...status("error", "Invalid worker lease identity."), unapplied: true };
  let podId = row.podId;
  if (!podId) {
    const candidate = await findPod(config, row.name);
    if (candidate) {
      await remember(row.name, candidate.id);
      podId = candidate.id;
    }
  }
  const pod = podId ? await getPod(config, podId) : null;
  const bootExpired = Date.now() - row.createdAt.getTime() >= workerBootMs;
  if (pod && pod.name !== row.name) return { ...status("error", "Worker identity has changed. Check the Runpod console."), unapplied: true };
  if (podId && !pod && Date.now() - row.createdAt.getTime() < podVisibilityGraceMs) {
    return { ...status("starting", "Waiting for the new pod to appear in Runpod."), unapplied: true };
  }
  if (!pod || pod.status === "TERMINATED") {
    // Retain the spend permit if the identity has not been verified by a
    // direct provider lookup. Even a Create receipt with an ID or a list hit
    // is not proof of absence if the corresponding pod never became visible.
    if (!pod && !row.providerSeenAt && !row.readyAt) {
      return { ...status(bootExpired ? "error" : "starting", bootExpired
        ? `Start was not confirmed. Verify ${row.name} with Runpod before releasing the start lock.`
        : "Waiting for Runpod to confirm the worker."), unapplied: true };
    }
    await drop({ ...row, podId });
    return off(config);
  }
  if (!row.providerSeenAt) {
    const now = new Date();
    await db().update(lease).set({ providerSeenAt: now })
      .where(and(leaseIs({ ...row, podId: pod.id }), isNull(lease.providerSeenAt)));
    row.providerSeenAt = now;
  }
  const active = { config, pod, row: { ...row, podId: pod.id } };
  if (row.terminationRequestedAt) return {
    ...status("stopping", "Termination requested. Waiting for Runpod to confirm the worker is gone."),
    active,
  };
  if (pod.status !== "RUNNING") {
    return {
      ...status(pod.status === "ERROR" || pod.status === "EXITED" || bootExpired ? "error" : "starting",
        bootExpired || pod.status === "ERROR" || pod.status === "EXITED"
          ? "Worker did not start or exited. Stop it or check the Runpod console."
          : "Runpod is preparing the worker."),
      active,
      ...(row.readyAt && ["ERROR", "EXITED"].includes(pod.status)
        ? { status: { phase: "error" as const, job: null, message: "Previously ready worker is unavailable.", ...forceAvailable(active) } }
        : {}),
    };
  }
  try {
    const current = await workerStatus(config, pod);
    if (!row.readyAt && (current.session?.stage === "ready" || current.phase === "ready" || current.phase === "busy")) {
      if (!await markReady(active)) return { ...status("stopping", "Worker startup was cancelled."), active };
      active.row.readyAt = new Date();
    }
    return { status: current, active };
  } catch (error) {
    if (!(error instanceof RunpodError) || error.code !== "worker_startup_pending") {
      return {
        ...status("error", error instanceof RunpodError ? error.message : "Could not verify the worker state. Check the Runpod console."),
        active,
      };
    }
    return {
      status: (row.readyAt || bootExpired)
        ? { phase: "error", job: null, message: "Worker is unreachable and may still be billing.", ...forceAvailable(active) }
        : { phase: "starting", job: null, message: "Waiting for the worker connection. Runpod may still be extracting its image." },
      active,
    };
  }
}

export async function getRunpodStatus(): Promise<RunpodStatus> {
  const config = runpodConfig();
  if (!config) return status("disabled").status;
  try {
    return (await inspect(config)).status;
  } catch {
    return status("error", "Could not verify GPU state. Check the Runpod console before trying again.").status;
  }
}

export async function startRunpod(settings: RunpodStart): Promise<RunpodStatus> {
  const config = runpodConfig();
  if (!config) return status("disabled").status;
  if (!config.sessionConfigured) {
    throw new RunpodError("session_worker_missing", "Configure the pinned session-capable worker image before starting a GPU.", 409);
  }
  // Commit the permit before making the paid call. Competing starts cannot
  // send another request, including across machines or after a process crash.
  const name = `vesper-d485-${randomUUID()}`;
  const [claimed] = await db().insert(lease).values({ id: key, name }).onConflictDoNothing().returning();
  if (!claimed) return getRunpodStatus();
  try {
    const result = await provision(config, name, settings, claimed.createdAt);
    const diagnostic = result.failure ?
      ` (Runpod HTTP ${result.failure.httpStatus}${result.failure.code ? `, ${result.failure.code}` : ""})` : "";
    if (result.rejected) {
      await drop(claimed);
      return status("error", `Runpod declined the start${diagnostic}. Check Runpod before trying again.`).status;
    }
    if (result.pod) await remember(name, result.pod.id);
    if (result.failure) {
      return status("starting", `Start not confirmed${diagnostic}. Checking whether a pod was created.`).status;
    }
  } catch {
    // The remote could have accepted the call. Retain the lease and reconcile
    // by name; do not return Off or make another Create call.
  }
  return status("starting", "Waiting for Runpod to confirm the worker.").status;
}

export async function stopRunpod(): Promise<RunpodStatus> {
  const config = runpodConfig();
  if (!config) return status("disabled").status;
  const snapshot = await inspect(config);
  if (!snapshot.active) return snapshot.status;
  const { active } = snapshot;
  if (active.row.terminationRequestedAt) return snapshot.status;
  if (active.pod.status !== "RUNNING") {
    const claimed = await claimTermination(active, false);
    if (!claimed) throw new RunpodError("stop_unconfirmed", "Previously ready worker is unavailable. Refresh before forcing a stop.", 409);
    await terminateConfirmed({ ...active, row: claimed });
    return status("stopping").status;
  }
  // The worker serializes stopping with admissions and drains accepted jobs.
  // If unreachable we cannot distinguish busy from idle. Never force-stop here.
  const response = await workerFetch(config, active.pod, "/stop", { method: "POST" });
  if (!response.ok) {
    throw new RunpodError("stop_unconfirmed", "Could not request a safe stop. Check the Runpod console; the GPU may still be billing.");
  }
  return status("stopping", "Finishing accepted work before shutdown.").status;
}

export async function activeRunpod() {
  const config = runpodConfig();
  if (!config) throw new RunpodError("disabled", "Runpod is disabled.", 409);
  const snapshot = await inspect(config);
  if (!snapshot.active || snapshot.active.pod.status !== "RUNNING") {
    throw new RunpodError("not_ready", "The GPU is not ready.", 409);
  }
  return snapshot;
}

/** One pass for the always-on app process; never creates or starts a worker. */
export async function maintainRunpodStartup(): Promise<boolean> {
  const config = runpodConfig();
  if (!config) return false;
  const snapshot = await inspect(config);
  const active = snapshot.active;
  if (!active) return snapshot.unapplied === true;
  if (active.row.terminationRequestedAt) {
    await terminateConfirmed(active);
    return true;
  }
  if (!active.row.readyAt && Date.now() - +active.row.createdAt >= workerBootMs) {
    // This compare-and-set arbitrates with every Ready observation, e.g.
    // when a second Machine is just about to admit a Video Lab job.
    const claimed = await claimTermination(active, false);
    if (claimed) await terminateConfirmed({ ...active, row: claimed });
  }
  return true;
}

export async function forceStopRunpod(expectedLease: string) {
  const config = runpodConfig();
  if (!config) throw new RunpodError("disabled", "Runpod is disabled.", 409);
  const { active, status: observed } = await inspect(config);
  if (!active || observed.forceStopLease !== expectedLease) {
    throw new RunpodError("force_stop_unavailable", "The selected unreachable worker is no longer eligible for Force stop.", 409);
  }
  const claimed = await claimTermination(active, true);
  if (!claimed) throw new RunpodError("force_stop_unavailable", "The worker state changed. Refresh before forcing a stop.", 409);
  await terminateConfirmed({ ...active, row: claimed });
  return status("stopping", "Forced termination requested. Waiting for Runpod to confirm it.").status;
}
