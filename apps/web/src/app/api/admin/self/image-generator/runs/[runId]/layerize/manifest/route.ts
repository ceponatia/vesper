import type { ImageGeneratorRun } from "@/contracts/images/image-generator";
import { jsonError, withOwnerAdminResource } from "@/server/api";
import { getImageGeneratorRunDetail } from "@/server/images";

export const GET = withOwnerAdminResource<{ runId: string }, ImageGeneratorRun>(
  "run",
  (user, { runId }) => getImageGeneratorRunDetail(runId, user.id),
  async (_user, run) => {
    const manifest = run.layerize?.manifest;
    if (run.status !== "succeeded" || !manifest) {
      return jsonError("not_found", "Layer manifest unavailable.", 404);
    }
    return Response.json(manifest, {
      headers: {
        "Content-Disposition": 'attachment; filename="layers.json"',
        "Cache-Control": "private, no-store",
      },
    });
  },
);
