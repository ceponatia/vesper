import { randomUUID } from "node:crypto";
import { and, eq, isNull } from "drizzle-orm";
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
const lease = runpodWorkerLease;
type Lease = typeof lease.$inferSelect;
type Active = { config: RunpodConfig; pod: Pod; row: Lease };
type Snapshot = { status: RunpodStatus; active?: Active };

function status(phase: RunpodStatus["phase"], message?: string): Snapshot {
  return { status: { phase, message, job: null } };
}

function off(config: RunpodConfig): Snapshot {
  return { status: { phase: "off", job: null, startAvailable: config.sessionConfigured,
    ...(config.sessionConfigured ? {} : { message: "Configure the pinned session worker image before starting a GPU." }) } };
}

async function drop(row: Lease) {
  // Exact lease identity; stale status reads cannot clear a subsequent worker.
  await db().delete(lease).where(and(eq(lease.id, key), eq(lease.name, row.name),
    row.podId ? eq(lease.podId, row.podId) : isNull(lease.podId)));
}

async function remember(name: string, podId: string) {
  await db().update(lease).set({ podId }).where(and(eq(lease.id, key), eq(lease.name, name), isNull(lease.podId)));
}

async function inspect(config: RunpodConfig): Promise<Snapshot> {
  const [row] = await db().select().from(lease).where(eq(lease.id, key));
  if (!row) return off(config);
  const pod = row.podId ? await getPod(config, row.podId) : await findPod(config, row.name);
  const bootExpired = Date.now() - row.createdAt.getTime() >= workerBootMs;
  if (pod && pod.name !== row.name) return status("error", "Worker identity has changed. Check the Runpod console.");
  if (row.podId && !pod && Date.now() - row.createdAt.getTime() < podVisibilityGraceMs) {
    return status("starting", "Waiting for the new pod to appear in Runpod.");
  }
  if (!pod || pod.status === "TERMINATED") {
    // An unacknowledged create is never retried on absence from a listing.
    if (!pod && !row.podId) {
      return status(bootExpired ? "error" : "starting", bootExpired
        ? `Start was not confirmed. Verify ${row.name} with Runpod before releasing the start lock.`
        : "Waiting for Runpod to confirm the worker.");
    }
    if (pod && !row.podId) await remember(row.name, pod.id);
    await drop(pod ? { ...row, podId: pod.id } : row);
    return off(config);
  }
  if (!row.podId) await remember(row.name, pod.id);
  const active = { config, pod, row: { ...row, podId: pod.id } };
  if (pod.status !== "RUNNING") {
    return {
      ...status(pod.status === "ERROR" || pod.status === "EXITED" || bootExpired ? "error" : "starting",
        bootExpired || pod.status === "ERROR" || pod.status === "EXITED"
          ? "Worker did not start or exited. Stop it or check the Runpod console."
          : "Runpod is preparing the worker."),
      active,
    };
  }
  try {
    return { status: await workerStatus(config, pod), active };
  } catch (error) {
    if (!(error instanceof RunpodError) || error.code !== "worker_startup_pending") {
      return {
        ...status("error", error instanceof RunpodError ? error.message : "Could not verify the worker state. Check the Runpod console."),
        active,
      };
    }
    return {
      ...status(bootExpired ? "error" : "starting",
        bootExpired ? "Worker is unreachable. It may still be billing. Check the Runpod console."
          : "Waiting for the worker connection. Runpod may still be extracting its image."),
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
  if (active.pod.status !== "RUNNING") {
    // A non-running provider state cannot admit work through Vesper. Stop
    // provisioning immediately rather than waiting for a worker HTTP port.
    await terminate(config, active.pod);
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
