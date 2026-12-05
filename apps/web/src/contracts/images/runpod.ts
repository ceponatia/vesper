import { z } from "zod";

export const runpodKind = z.enum(["image", "video"]);
export type RunpodKind = z.infer<typeof runpodKind>;
export const runpodPhase = z.enum(["disabled", "off", "starting", "ready", "busy", "stopping", "error"]);
export const runpodJob = z.object({
  id: z.uuid(),
  kind: runpodKind,
  phase: z.enum(["queued", "running", "output", "saved", "failed"]),
});
export const runpodStatus = z.object({
  phase: runpodPhase,
  message: z.string().optional(),
  job: runpodJob.nullable().default(null),
});
export type RunpodStatus = z.infer<typeof runpodStatus>;
