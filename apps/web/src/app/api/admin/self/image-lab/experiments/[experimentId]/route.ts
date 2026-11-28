import type { NextRequest } from "next/server";
import { imageLabRecordVerdictRequestSchema } from "@vesper/image-system/lab";
import { jobCapRejection, jsonError, jsonOk, readBody, startJob, withOwnerAdmin } from "@/server/api";
import {
  claimImageLabCivitaiRecovery,
  claimImageLabWiroRecovery,
  deleteImageLabExperiment,
  getImageLabExperimentDetail,
  recordImageLabVerdict,
  recoverImageLabCivitaiOutput,
  releaseImageLabCivitaiRecovery,
  recoverImageLabWiroOutput,
  releaseImageLabWiroRecovery,
} from "@/server/images";

type Params = { experimentId: string };

/**
 * One Advanced Image Lab experiment: what was sent, what came back, and what the
 * reviewing admin ruled.
 *
 * Ids only, never bytes or URLs — the result and its references are named by
 * image id and fetched, if at all, through the authorized image file route, the
 * same privacy boundary every image admin surface keeps.
 *
 * An experiment that is not this admin's answers the same 404 a nonexistent one
 * does: the service's `(id, owner)` selection is the authorization root, and the
 * route never confirms a foreign experiment exists.
 */
export const GET = withOwnerAdmin<Params>(async (user, _req, ctx) => {
  const { experimentId } = await ctx.params;
  const experiment = await getImageLabExperimentDetail(experimentId, user.id);
  if (experiment === null) return jsonError("not_found", "experiment not found", 404);
  return jsonOk({ experiment });
});

/**
 * Record the probe verdict — the one fact the whole Stage 0 protocol exists to
 * produce, and the one no provider schema can produce: whether the output's
 * limbs match the skeleton is a judgment made by looking at the image.
 *
 * The note is required by the request schema, because a ruling with nothing
 * written beside it is indistinguishable from a misclick six months later, and
 * this ruling decides whether the plan runs on 2511 or on a second connector.
 */
export const PATCH = withOwnerAdmin<Params>(async (user, req: NextRequest, ctx) => {
  const { experimentId } = await ctx.params;
  const body = await readBody(req, imageLabRecordVerdictRequestSchema);
  if (!body.ok) return body.response;

  const result = await recordImageLabVerdict(experimentId, user.id, body.value);
  if (result === null) return jsonError("not_found", "experiment not found", 404);
  if (!result.ok) return jsonError(result.refusal.code, result.refusal.message, 400);
  return jsonOk({ experiment: result.experiment });
});

/** Queue a read-only recovery of the existing paid output, never a replacement render. */
export const POST = withOwnerAdmin<Params>(async (user, req, ctx) => {
  const { experimentId } = await ctx.params;
  const civitai = await claimImageLabCivitaiRecovery(experimentId, user.id);
  const wiro = !civitai.ok && civitai.reason === "unavailable" ? await claimImageLabWiroRecovery(experimentId, user.id) : null;
  const recovery = civitai.ok ? {
    read: () => recoverImageLabCivitaiOutput(civitai.claim),
    release: () => releaseImageLabCivitaiRecovery(civitai.claim),
  } : wiro?.ok ? {
    read: () => recoverImageLabWiroOutput(wiro.claim),
    release: () => releaseImageLabWiroRecovery(wiro.claim),
  } : null;
  if (!recovery) return !civitai.ok && civitai.reason === "not_found"
    ? jsonError("not_found", "experiment not found", 404)
    : jsonError("image_lab.recovery_unavailable", "This experiment has no original image available to recover right now.", 409);

  try {
    const job = await startJob({
      type: "lab_image",
      ownerId: user.id,
      payload: { experimentId, recovery: true },
      run: async ({ reportProviderOutcome }) => {
        // Recovery does not produce a new provider render-health observation.
        reportProviderOutcome(null);
        return recovery.read();
      },
    });
    if (job.ok) return jsonOk({ queued: true }, 202);
    await recovery.release();
    return jobCapRejection(job, user, req);
  } catch (error) {
    await recovery.release();
    throw error;
  }
});

/** Hard-delete the experiment and the hidden render it produced. Fixtures stay — they are shared bench equipment. */
export const DELETE = withOwnerAdmin<Params>(async (user, _req, ctx) => {
  const { experimentId } = await ctx.params;
  const result = await deleteImageLabExperiment(experimentId, user.id);
  if (result.held) return jsonError("image_lab.cleanup_held", "The Wiro task or file cleanup could not be confirmed. The experiment was kept.", 409);
  if (!result.deleted) return jsonError("not_found", "experiment not found", 404);
  return jsonOk({ ok: true });
});
