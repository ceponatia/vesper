import { backpressureRejection, jobCapRejection, jsonError, jsonOk, readBody, withAuthorizedResource } from "@/server/api";
import { recoverReferenceView } from "@/server/images";
import { ownedCharacter, parseSlot, referenceViewRecoverBodySchema, referenceViewRecoverMessages, type OwnedCharacter, type ReferenceViewSlotParams } from "../../../shared";

/**
 * Recover a failed attempt's paid-for render. No budget charge and never a new
 * workflow: the render already ran and was paid for, so recovery only
 * re-downloads its output. It is still image work — a download and a decode
 * that can hold a worker for minutes — so it is admitted as image work: the
 * image lane's rate bucket, its backpressure shed before the recovery starts
 * (503), and a slot of the owner's job cap, counted with everything else they
 * have in flight (429 `too_many_active_jobs`). Neither admission refusal
 * touches the failed attempt or its offer, so the owner can try again.
 */
export const POST = withAuthorizedResource<ReferenceViewSlotParams, OwnedCharacter>(
  "character", ownedCharacter,
  async (user, _character, req, ctx) => {
    const params = await ctx.params;
    const view = parseSlot(params);
    if (!view) return jsonError("not_found", "no such reference view", 404);
    const body = await readBody(req, referenceViewRecoverBodySchema);
    if (!body.ok) return body.response;
    const shed = await backpressureRejection("image", user, req);
    if (shed) return shed;
    const result = await recoverReferenceView({ characterId: params.id, ownerId: user.id, view, ...body.value });
    if (result.status === "job_cap") return jobCapRejection(result, user, req);
    if (result.status !== "recovered") {
      return jsonError(result.status, referenceViewRecoverMessages[result.status], result.status === "not_found" ? 404 : 409);
    }
    return jsonOk({ view: result.view });
  }, { limit: "image_generate" },
);
