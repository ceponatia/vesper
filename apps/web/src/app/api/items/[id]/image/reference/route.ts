import { itemReferenceImageIdSchema, itemReferenceUploadRequestSchema } from "@/contracts/images/item-references";
import { dailyBudgetRejection, decodedDataUrlBytes, jsonError, jsonOk, readBody, storageQuotaDecisionRejection, withUser } from "@/server/api";
import { ownsItem } from "@/server/api/item-owner";
import { removeItemReference, uploadItemReference } from "@/server/images";

type Params = { id: string };

function writeResponse(result: Awaited<ReturnType<typeof uploadItemReference>>, created = false) {
  if (result.status === "written") return jsonOk({ referenceImageId: result.referenceImageId }, created ? 201 : 200);
  if (result.status === "not_found") return jsonError("not_found", "item not found", 404);
  if (result.status === "changed") return jsonError("item_reference_changed", "The reference photo changed. Refresh and try again.", 409);
  return jsonError("bad_request", result.status === "rejected" ? result.error : "Could not save that reference photo.", 400);
}

export const POST = withUser<Params>(async (user, req, ctx) => {
  const { id } = await ctx.params;
  if (!(await ownsItem(user.id, id))) return jsonError("not_found", "item not found", 404);
  const body = await readBody(req, itemReferenceUploadRequestSchema);
  if (!body.ok) return body.response;
  const blocked = await dailyBudgetRejection("upload_bytes_day", user, req, decodedDataUrlBytes(body.value.dataUrl));
  if (blocked) return blocked;
  const outcome = await uploadItemReference({ itemId: id, ownerId: user.id, ...body.value });
  if (outcome.status === "quota") return storageQuotaDecisionRejection(outcome.quota, user, req);
  return writeResponse(outcome, true);
}, { limit: "upload" });

export const DELETE = withUser<Params>(async (user, req, ctx) => {
  const { id } = await ctx.params;
  if (!(await ownsItem(user.id, id))) return jsonError("not_found", "item not found", 404);
  const expected = itemReferenceImageIdSchema.safeParse(req.nextUrl.searchParams.get("imageId"));
  if (!expected.success) return jsonError("bad_request", "Choose a reference photo to remove.", 400);
  return writeResponse(await removeItemReference({ itemId: id, ownerId: user.id, expectedImageId: expected.data }));
});
