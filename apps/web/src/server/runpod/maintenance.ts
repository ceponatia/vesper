import { maintainRunpodStartup } from "./controller";
import { recoverVideoLabJob } from "./jobs";
import { pendingVideoRuns } from "./video-history";
import { videoSpoolConfigured } from "./video-spool";

const paceMs = 45_000;
const maxWindowMs = 3 * 60 * 60_000; // Long enough for the 2h admission limit and the bounded render drain.
let until = 0;
let timer: ReturnType<typeof setTimeout> | undefined;
let active = false;
let kicked = false;

async function recoverAfterShutdown() {
  const owner = process.env.VESPER_RUNPOD_OWNER_ID;
  if (!owner || !videoSpoolConfigured()) return;
  // A bounded pass at boot or once the active lease is gone. Older receipts
  // remain manually recoverable until the storage lifecycle expires.
  const pending = await pendingVideoRuns(owner, new Date(Date.now() - maxWindowMs), 3);
  for (const job of pending) {
    await recoverVideoLabJob(owner, job.id).catch(() => undefined);
  }
}

async function tick() {
  timer = undefined;
  if (active) return;
  active = true;
  kicked = false;
  let more = true;
  try {
    more = await maintainRunpodStartup();
    if (!more) await recoverAfterShutdown();
  } catch {
    // Never print remote responses, presigned URLs, or database/worker keys.
    console.warn("[runpod] maintenance unconfirmed; rechecking within the session window");
  } finally {
    active = false;
    if ((more && Date.now() < until) || kicked) {
      timer = setTimeout(() => void tick(), kicked ? 0 : paceMs);
      timer.unref();
    }
  }
}

export function kickRunpodMaintenance() {
  // The Fly web Machine is configured always-on. On restart instrumentation
  // looks up the existing durable lease; when idle we schedule no reads.
  if (process.env.VESPER_RUNPOD_ENABLED !== "true") return;
  until = Date.now() + maxWindowMs;
  kicked = true;
  if (active || timer) return;
  timer = setTimeout(() => void tick(), 0);
  timer.unref();
}
