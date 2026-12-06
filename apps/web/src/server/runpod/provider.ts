import { createHmac, timingSafeEqual } from "node:crypto";
import { z } from "zod";
import { parseOrNull } from "@/lib/parse";
import { runpodStatus, type RunpodStart } from "@/contracts/images/runpod";

const api = "https://api.runpod.io/v2/pods";
const workerPort = 8080;
const id = z.string().regex(/^[A-Za-z0-9_-]+$/).max(128);
const podSchema = z.object({
  id,
  name: z.string(),
  status: z.enum(["PROVISIONING", "STARTING", "RUNNING", "EXITED", "ERROR", "TERMINATED"]),
});
const listSchema = z.object({
  pods: z.array(podSchema),
  pagination: z.object({ nextCursor: z.string().nullable(), hasNextPage: z.boolean() }),
});
export type Pod = z.infer<typeof podSchema>;

export class RunpodError extends Error {
  constructor(readonly code: string, message: string, readonly status = 502) {
    super(message);
  }
}

export function runpodConfig() {
  if (process.env.VESPER_RUNPOD_ENABLED !== "true") return null;
  const config = {
    key: process.env.VESPER_RUNPOD_API_KEY?.trim(),
    master: process.env.VESPER_RUNPOD_WORKER_SECRET?.trim(),
    image: process.env.VESPER_RUNPOD_SESSION_IMAGE?.trim() || process.env.VESPER_RUNPOD_IMAGE?.trim(),
    sessionConfigured: Boolean(process.env.VESPER_RUNPOD_SESSION_IMAGE?.trim()),
    volume: process.env.VESPER_RUNPOD_VOLUME_ID?.trim(),
    globalVolume: process.env.VESPER_RUNPOD_GLOBAL_VOLUME_ID?.trim(),
    externalVolume: process.env.VESPER_RUNPOD_EXTERNAL_VOLUME_ID?.trim(),
    dataCenter: process.env.VESPER_RUNPOD_DATA_CENTER?.trim(),
    gpu: process.env.VESPER_RUNPOD_GPU?.trim() || "NVIDIA L40S",
    registry: process.env.VESPER_RUNPOD_REGISTRY_ID?.trim(),
    callback: process.env.VESPER_RUNPOD_CALLBACK_URL?.trim(),
    watchdogSecret: process.env.VESPER_RUNPOD_WATCHDOG_SECRET_NAME?.trim(),
  };
  const { key, master, image, volume, globalVolume, externalVolume, dataCenter, gpu, watchdogSecret, callback, registry } = config;
  const storage = ([
    ["network", volume], ["global", globalVolume], ["external", externalVolume],
  ] as const).filter(([, volumeId]) => volumeId);
  const [mountKind, mountId] = storage[0] ?? [];
  const parsedMountId = id.safeParse(mountId);
  if (!key || !master || master.length < 32 || !image || !/@sha256:[a-f0-9]{64}$/.test(image)
    || storage.length !== 1 || !mountKind || !parsedMountId.success
    || (mountKind === "network" && !dataCenter)
    || (dataCenter && !id.safeParse(dataCenter).success)
    || (registry && !id.safeParse(registry).success)
    || !callback || !/^https:\/\/[a-z0-9.-]+\/api\/runpod-worker\/complete$/.test(callback)
    || !watchdogSecret || !id.safeParse(watchdogSecret).success) {
    throw new RunpodError("configuration", "Runpod is enabled but the pinned image, volume, or credentials are not configured.", 503);
  }
  const mount = { [mountKind]: [{ volumeId: parsedMountId.data, path: "/workspace" }] };
  return { key, master, image, sessionConfigured: config.sessionConfigured, mount, dataCenter, gpu, watchdogSecret, callback, registry };
}

export type RunpodConfig = NonNullable<ReturnType<typeof runpodConfig>>;

function runpodFetch(config: RunpodConfig, path: string, init?: RequestInit, send: typeof fetch = fetch) {
  return send(api + path, {
    ...init,
    headers: { authorization: `Bearer ${config.key}`, "content-type": "application/json" },
    cache: "no-store",
    redirect: "error",
    signal: AbortSignal.timeout(20_000),
  });
}

// No scheduling, retries, or fall-through to a differently priced GPU.
export function podCreateBody(config: RunpodConfig, name: string, settings: RunpodStart, createdAt: Date) {
  if (!config.sessionConfigured) {
    throw new RunpodError("session_worker_missing", "Configure the pinned session-capable worker image before starting a GPU.", 409);
  }
  return {
    name,
    cloud: "SECURE",
    image: config.image,
    ...(config.registry ? { registry: config.registry } : {}),
    disk: 35,
    gpu: { id: config.gpu, count: 1, minCudaVersion: "12.8", minRamPerGpu: 32 },
    ...(config.dataCenter ? { dataCenterIds: [config.dataCenter] } : {}),
    mounts: config.mount,
    ports: [`${workerPort}/http`],
    startJupyter: false,
    startSsh: false,
    env: {
      VESPER_SESSION_PROFILE: settings.profile,
      VESPER_SESSION_IDLE_MINUTES: settings.idleMinutes === null ? "off" : String(settings.idleMinutes),
      VESPER_SESSION_MAX_MINUTES: String(settings.maxMinutes),
      VESPER_SESSION_CREATED_AT_MS: String(createdAt.getTime()),
      VESPER_WORKER_TOKEN: workerToken(config, name),
      VESPER_WORKER_NAME: name,
      VESPER_WORKER_CALLBACK: config.callback,
      VESPER_WATCHDOG_KEY: `{{ RUNPOD_SECRET_${config.watchdogSecret} }}`,
    },
  };
}

const createProblem = z.object({
  code: z.enum([
    "GPU_CONCURRENCY_EXCEEDED",
    "HIGH_PERFORMANCE_GPU_CONCURRENCY_EXCEEDED",
    "CPU_CONCURRENCY_EXCEEDED",
    "INSTANT_CLUSTER_NODE_LIMIT_EXCEEDED",
    "FLASHBOOT_ENDPOINT_LIMIT_EXCEEDED",
    "NETWORK_VOLUME_SIZE_EXCEEDED",
  ]),
});
const definitiveCreateStatuses = new Set([400, 401, 402, 403, 404, 422, 429]);
const maxProblemBytes = 8 * 1024;

async function readCreateProblemCode(response: Response) {
  const reader = response.body?.getReader();
  if (!reader) return undefined;
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const part = await reader.read();
      if (part.done) break;
      size += part.value.byteLength;
      if (size > maxProblemBytes) return undefined;
      chunks.push(part.value);
    }
    return parseOrNull(createProblem, JSON.parse(Buffer.concat(chunks, size).toString("utf8")))?.code;
  } catch {
    // A missing or unreadable problem body never hides the HTTP status.
    return undefined;
  } finally {
    await reader.cancel().catch(() => undefined);
  }
}

export async function provision(config: RunpodConfig, name: string, settings: RunpodStart, createdAt: Date) {
  const response = await runpodFetch(config, "", {
    method: "POST",
    body: JSON.stringify(podCreateBody(config, name, settings, createdAt)),
  });
  if (!response.ok) {
    const httpStatus = response.status;
    const code = await readCreateProblemCode(response);
    // Diagnostics must never change which refusals can release the spend lease.
    // Only a known GPU account-limit conflict confirms that no pod was placed.
    const rejected = definitiveCreateStatuses.has(httpStatus) || (httpStatus === 409 &&
      (code === "GPU_CONCURRENCY_EXCEEDED" || code === "HIGH_PERFORMANCE_GPU_CONCURRENCY_EXCEEDED"));
    const failure = { httpStatus, code };
    // Never include the raw response, request, headers, or exception values.
    console.warn("[runpod] create refused or unconfirmed", { ...failure, rejected });
    return { pod: null, rejected, failure };
  }
  const pod = parseOrNull(podSchema, await response.json());
  return { pod: pod?.name === name ? pod : null, rejected: false, failure: null };
}

export async function getPod(config: RunpodConfig, podId: string): Promise<Pod | null> {
  if (!id.safeParse(podId).success) throw new RunpodError("invalid_pod", "Stored worker identity is invalid.");
  const response = await runpodFetch(config, `/${podId}`);
  if (response.status === 404) return null;
  const pod = response.ok ? parseOrNull(podSchema, await response.json()) : null;
  if (!pod || pod.id !== podId) throw new RunpodError("pod_unknown", "Runpod could not confirm the worker state.");
  return pod;
}

export async function findPod(config: RunpodConfig, name: string): Promise<Pod | null> {
  let path = "?limit=100";
  let match: Pod | null = null;
  for (let page = 0; page < 20; page += 1) {
    const response = await runpodFetch(config, path);
    const list = response.ok ? parseOrNull(listSchema, await response.json()) : null;
    if (!list) break;
    for (const pod of list.pods) {
      if (pod.name !== name || pod.status === "TERMINATED") continue;
      if (match && match.id !== pod.id) throw new RunpodError("duplicate_pods", "Multiple managed pods found. Check the Runpod console.");
      match = pod;
    }
    if (!list.pagination.hasNextPage) return match;
    if (!list.pagination.nextCursor) break;
    path = `?limit=100&cursor=${encodeURIComponent(list.pagination.nextCursor)}`;
  }
  throw new RunpodError("pod_unknown", "Runpod did not return a complete worker inventory.");
}

export async function terminate(config: RunpodConfig, pod: Pod) {
  const response = await runpodFetch(config, `/${pod.id}`, { method: "DELETE" });
  if (!response.ok && response.status !== 404) {
    throw new RunpodError("stop_unconfirmed", "Runpod did not confirm shutdown. Check the Runpod console.");
  }
}

function workerToken(config: RunpodConfig, name: string) {
  return createHmac("sha256", config.master).update(name).digest("hex");
}

export function validWorkerToken(config: RunpodConfig, name: string, authorization: string | null) {
  const supplied = Buffer.from(authorization ?? "");
  const expected = Buffer.from(`Bearer ${workerToken(config, name)}`);
  return supplied.length === expected.length && timingSafeEqual(supplied, expected);
}

export function workerFetch(config: RunpodConfig, pod: Pod, path: string, init?: RequestInit, timeout = 20_000) {
  if (!/^[A-Za-z0-9]+$/.test(pod.id)) throw new RunpodError("invalid_pod", "Runpod returned an invalid proxy identity.");
  const headers = new Headers(init?.headers);
  headers.set("authorization", `Bearer ${workerToken(config, pod.name)}`);
  return fetch(`https://${pod.id}-${workerPort}.proxy.runpod.net${path}`, {
    ...init, headers,
    redirect: "error",
    cache: "no-store",
    signal: AbortSignal.timeout(timeout),
  });
}

export async function workerStatus(config: RunpodConfig, pod: Pod) {
  const response = await workerFetch(config, pod, "/status").catch((error: unknown) => {
    if (error instanceof Error && ["TypeError", "TimeoutError", "AbortError"].includes(error.name)) {
      throw new RunpodError("worker_startup_pending", "Waiting for the worker connection.");
    }
    throw error;
  });
  if ([404, 502, 503, 504].includes(response.status)) {
    throw new RunpodError("worker_startup_pending", "Waiting for the worker connection.");
  }
  if (response.status === 401 || response.status === 403) {
    throw new RunpodError("worker_auth", "The worker rejected Vesper's credentials. Check the Runpod console.");
  }
  const status = response.ok ? parseOrNull(runpodStatus, await response.json().catch(() => null)) : null;
  if (!status) throw new RunpodError("worker_status_invalid", "The worker did not report a compatible status. Check the Runpod console.");
  return status;
}
