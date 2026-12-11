import { z } from "zod";
import { hostedVideoModel, type HostedVideoDraft, type VideoRole } from "@/contracts/images/video-lab";
import { deleteWiroTaskFiles, downloadWiroOutput, hasWiro, readWiroTask, submitWiroTask } from "@/server/ai";
import { isVideoMp4 } from "./output";

const outputs = z.array(z.object({ url: z.url(), contenttype: z.literal("video/mp4") })).length(1);
const fields = { startFrame: "inputImage", endFrame: "inputImageLast" } as const;
export type VideoFrames = Partial<Record<VideoRole, Buffer>>;

export function hostedVideoInput(settings: HostedVideoDraft, frames: VideoFrames) {
  const form = new FormData();
  for (const [key, value] of Object.entries({
    prompt: settings.prompt, duration: settings.seconds, quality: settings.size,
    seed: settings.seed ?? 0, motionMode: "normal", audioSwitch: settings.audio, multiClipSwitch: false,
    ...(settings.ratio === undefined ? {} : { ratio: settings.ratio }),
  })) form.append(key, String(value));

  for (const role of Object.keys(fields) as VideoRole[]) {
    const bytes = frames[role];
    if (bytes) form.append(fields[role], new Blob([new Uint8Array(bytes)], { type: "image/png" }), `${role}.png`);
  }
  return form;
}

export const wiroVideo = {
  provider: "wiro",
  model: hostedVideoModel,
  available: hasWiro,
  async submit(settings: HostedVideoDraft, frames: VideoFrames) {
    return submitWiroTask(hostedVideoModel, hostedVideoInput(settings, frames));
  },
  async poll(taskId: string, token: string) {
    const task = await readWiroTask(taskId, token);
    if (!task) return { state: "unconfirmed" } as const;
    if (task.status === "task_cancel" || (task.status === "task_postprocess_end" && task.pexit && task.pexit !== "0")) {
      return { state: "failed" } as const;
    }
    if (task.status !== "task_postprocess_end") return { state: "pending" } as const;
    if (task.pexit !== "0") return { state: "unconfirmed" } as const;
    const parsed = outputs.safeParse(task.outputs);
    const item = parsed.success ? parsed.data[0] : undefined;
    if (!item) return { state: "unavailable" } as const;
    const bytes = await downloadWiroOutput(item.url, AbortSignal.timeout(45_000), 128 * 1024 * 1024);
    return bytes && isVideoMp4(bytes) ? { state: "ready", bytes } as const : { state: "unavailable" } as const;
  },
  cleanup: deleteWiroTaskFiles,
} as const;
