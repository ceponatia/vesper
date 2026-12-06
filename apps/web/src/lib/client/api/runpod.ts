import { z } from "zod";
import { runpodJob, runpodStatus, videoHistory, type RunpodKind, type RunpodStart } from "@/contracts/images/runpod";
import type { VideoSettings } from "@/contracts/images/video-lab";
import { apiGet, apiPost, withQuery } from "./http";

const url = "/api/admin/self/runpod";

export const runpodApi = {
  status: () => apiGet(runpodStatus, url),
  start: (settings: RunpodStart) => apiPost(runpodStatus, url, { action: "start", confirmSpend: true, ...settings }),
  changeIdle: (idleMinutes: RunpodStart["idleMinutes"]) => apiPost(runpodStatus, url, { action: "idle", idleMinutes }),
  stop: () => apiPost(runpodStatus, url, { action: "stop" }),
  forceStop: (lease: string) => apiPost(runpodStatus, url, { action: "force_stop", lease, confirmLoss: true }),
  submit: (input: { id: string; kind: RunpodKind; path: string; prompt: string }) =>
    apiPost(z.object({ job: runpodJob }), url, { action: "submit", ...input }),
  submitVideo: (id: string, settings: VideoSettings) =>
    apiPost(z.object({ job: runpodJob }), url, { action: "submit_video", id, settings }),
  recoverVideo: (id: string) => apiPost(z.object({ path: z.string() }), url, { action: "recover_video", id }),
  videoHistory: (before?: string) => apiGet(videoHistory, withQuery(`${url}/video-history`, { before })),
  import: (id: string) => apiPost(z.object({ path: z.string(), confirmed: z.boolean() }), url, { action: "import", id }),
};
