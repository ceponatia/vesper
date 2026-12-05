import { z } from "zod";
import { runpodJob, runpodStatus, type RunpodKind } from "@/contracts/images/runpod";
import { apiGet, apiPost } from "./http";

const url = "/api/admin/self/runpod";

export const runpodApi = {
  status: () => apiGet(runpodStatus, url),
  start: () => apiPost(runpodStatus, url, { action: "start", confirmSpend: true }),
  stop: () => apiPost(runpodStatus, url, { action: "stop" }),
  submit: (input: { id: string; kind: RunpodKind; path: string; prompt: string }) =>
    apiPost(z.object({ job: runpodJob }), url, { action: "submit", ...input }),
  import: (id: string) => apiPost(z.object({ path: z.string(), confirmed: z.boolean() }), url, { action: "import", id }),
};
