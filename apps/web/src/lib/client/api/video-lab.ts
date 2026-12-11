import { z } from "zod";
import { videoHistory } from "@/contracts/images/runpod";
import { hostedVideoRun, type HostedVideoDraft } from "@/contracts/images/video-lab";
import { apiGet, apiPost, withQuery } from "./http";

const url = "/api/admin/self/video-lab";
const list = z.object({ runs: z.array(hostedVideoRun), nextCursor: z.uuid().nullable(), available: z.boolean() });
const entry = z.object({ run: hostedVideoRun });

export const videoLabApi = {
  list: (before?: string) => apiGet(list, withQuery(url, { before })),
  history: (before?: string) => apiGet(videoHistory, withQuery(`${url}/history`, { before })),
  submit: (id: string, settings: HostedVideoDraft) => apiPost(entry, url, { action: "submit", id, settings }),
  refresh: (id: string) => apiPost(entry, url, { action: "refresh", id }),
  recoverLegacy: (id: string) => apiPost(z.object({ path: z.string() }), url, { action: "recover_legacy", id }),
};
