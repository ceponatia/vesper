import type { NextRequest } from "next/server";
import { jobCapRejection, jsonOk, startJob } from "@/server/api";
import {
  deleteImageGeneratorRun,
  type ImageGeneratorRunRow,
  runImageGeneratorRun,
  toWireImageGeneratorRun,
} from "@/server/images";

export async function enqueueImageGeneratorRun(
  user: { id: string },
  req: NextRequest,
  run: ImageGeneratorRunRow,
): Promise<Response> {
  const job = await startJob({
    type: "generator_image",
    ownerId: user.id,
    payload: { runId: run.id },
    run: async ({ reportProviderOutcome }) => {
      const result = await runImageGeneratorRun(run.id, user.id);
      reportProviderOutcome(result.providerOutcome);
      return result;
    },
  });
  if (!job.ok) {
    await deleteImageGeneratorRun(run.id, user.id);
    return jobCapRejection(job, user, req);
  }
  return jsonOk({ run: toWireImageGeneratorRun(run) }, 201);
}
