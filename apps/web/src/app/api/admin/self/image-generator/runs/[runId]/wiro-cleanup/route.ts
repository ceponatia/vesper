import type { ImageGeneratorRun } from "@/contracts/images/image-generator";
import { jsonError, jsonOk, withOwnerAdminResource } from "@/server/api";
import { getImageGeneratorRunDetail, retryWiroGeneratorCleanup } from "@/server/images";

type Params = { runId: string };

export const POST = withOwnerAdminResource<Params, ImageGeneratorRun>(
  "run",
  (user, params) => getImageGeneratorRunDetail(params.runId, user.id),
  async (user, run) => {
    if (!run.wiroCleanup) return jsonError("wiro_cleanup_ineligible", "This run has no Wiro task.", 409);
    await retryWiroGeneratorCleanup(run.id, user.id);
    const updated = await getImageGeneratorRunDetail(run.id, user.id);
    if (!updated) return jsonError("not_found", "The run no longer exists.", 404);
    return jsonOk({ run: updated });
  },
);
