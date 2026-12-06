import { z } from "zod";
import { runpodIdleMinutes, runpodKind, runpodStart } from "@/contracts/images/runpod";
import { videoSubmission } from "@/contracts/images/video-lab";
import { AdminFilesError } from "@/server/admin-files";
import { jsonError, jsonOk, readBody, withOwnerAdmin } from "@/server/api";
import { changeRunpodIdleLimit, forceStopRunpod, getRunpodStatus, importRunpodJob, kickRunpodMaintenance, recoverVideoLabJob, RunpodError, startRunpod, stopRunpod, submitRunpodJob, submitVideoLabJob, videoSpoolConfigured } from "@/server/runpod";

export const runtime = "nodejs";

const command = z.discriminatedUnion("action", [
  runpodStart.extend({ action: z.literal("start"), confirmSpend: z.literal(true) }),
  z.object({ action: z.literal("idle"), idleMinutes: runpodIdleMinutes }),
  z.object({ action: z.literal("stop") }),
  z.strictObject({ action: z.literal("force_stop"), lease: z.string().regex(/^vesper-d485-[a-f0-9-]{36}$/),
    confirmLoss: z.literal(true) }),
  z.object({ action: z.literal("submit"), id: z.uuid(), kind: runpodKind,
    path: z.string().trim().min(1).max(4096), prompt: z.string().trim().min(1).max(2000) }),
  z.strictObject({ action: z.literal("submit_video"), id: z.uuid(), settings: videoSubmission }),
  z.object({ action: z.literal("import"), id: z.uuid() }),
  z.strictObject({ action: z.literal("recover_video"), id: z.uuid() }),
]);

function authorized(userId: string) {
  return process.env.VESPER_RUNPOD_OWNER_ID === userId;
}

function expectedError(error: unknown) {
  if (error instanceof RunpodError || error instanceof AdminFilesError) return jsonError(error.code, error.message, error.status);
  return jsonError("runpod_unconfirmed", "Runpod did not confirm the operation. Refresh status before retrying.", 502);
}

export const GET = withOwnerAdmin(async (user) => {
  if (!authorized(user.id)) return jsonError("not_found", "not found", 404);
  try {
    return jsonOk({ ...await getRunpodStatus(), videoSpoolReady: videoSpoolConfigured() });
  } catch (error) {
    return expectedError(error);
  }
});

export const POST = withOwnerAdmin(async (user, req) => {
  if (!authorized(user.id)) return jsonError("not_found", "not found", 404);
  const body = await readBody(req, command);
  if (!body.ok) return body.response;
  try {
    const input = body.value;
    switch (input.action) {
      case "start":
        try { return jsonOk(await startRunpod(input)); } finally { kickRunpodMaintenance(); }
      case "idle": return jsonOk(await changeRunpodIdleLimit(input.idleMinutes));
      case "stop":
        try { return jsonOk(await stopRunpod()); } finally { kickRunpodMaintenance(); }
      case "force_stop":
        try { return jsonOk(await forceStopRunpod(input.lease)); } finally { kickRunpodMaintenance(); }
      case "submit": return jsonOk(await submitRunpodJob(input.id, input.kind, input.prompt, input.path), 202);
      case "submit_video": return jsonOk(await submitVideoLabJob(input.id, user.id, input.settings), 202);
      case "recover_video": return jsonOk(await recoverVideoLabJob(user.id, input.id));
      case "import": return jsonOk(await importRunpodJob(input.id));
    }
  } catch (error) {
    return expectedError(error);
  }
});
