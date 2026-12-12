import { itemReferenceImageIdSchema, itemReferencePublishRequestSchema, itemReferenceUploadRequestSchema } from "@/contracts/images/item-references";
import { dailyBudgetRejection, decodedDataUrlBytes, jsonError, jsonOk, readBody, storageQuotaDecisionRejection, withAuthorizedResource, loadOwnedItemImageResource, type ItemImageParams } from "@/server/api";
import { publishItemReferenceImage, removeItemReference, uploadItemReference } from "@/server/images";

function writeResponse(result: Awaited<ReturnType<typeof uploadItemReference>>, created = false) {
  if (result.status === "written") return jsonOk({ referenceImageId: result.referenceImageId }, created ? 201 : 200);
  if (result.status === "not_found") return jsonError("not_found", "item not found", 404);
  if (result.status === "changed") return jsonError("item_reference_changed", "The reference photo changed. Refresh and try again.", 409);
  return jsonError("bad_request", result.status === "rejected" ? result.error : "Could not save that reference photo.", 400);
}

export const POST = withAuthorizedResource<ItemImageParams, ItemImageParams>("item", loadOwnedItemImageResource, async (user, { id }, req) => {
  const body = await readBody(req, itemReferenceUploadRequestSchema);
  if (!body.ok) return body.response;
  const blocked = await dailyBudgetRejection("upload_bytes_day", user, req, decodedDataUrlBytes(body.value.dataUrl));
  if (blocked) return blocked;
  const outcome = await uploadItemReference({ itemId: id, ownerId: user.id, ...body.value });
  if (outcome.status === "quota") return storageQuotaDecisionRejection(outcome.quota, user, req);
  return writeResponse(outcome, true);
}, { limit: "upload" });

export const DELETE = withAuthorizedResource<ItemImageParams, ItemImageParams>("item", loadOwnedItemImageResource, async (user, { id }, req) => {
  const expected = itemReferenceImageIdSchema.safeParse(req.nextUrl.searchParams.get("imageId"));
  if (!expected.success) return jsonError("bad_request", "Choose a reference photo to remove.", 400);
  return writeResponse(await removeItemReference({ itemId: id, ownerId: user.id, expectedImageId: expected.data }));
});

/** Publish a copy of the selected private photo; this is storage work, never a render. */
export const PATCH = withAuthorizedResource<ItemImageParams, ItemImageParams>("item", loadOwnedItemImageResource, async (user, { id }, req) => {
  const body = await readBody(req, itemReferencePublishRequestSchema);
  if (!body.ok) return body.response;
  const result = await publishItemReferenceImage({ itemId: id, ownerId: user.id, ...body.value });
  if (result.status === "published") return jsonOk({ imageId: result.imageId }, 201);
  if (result.status === "quota") return storageQuotaDecisionRejection(result.quota, user, req);
  if (result.status === "not_found") return jsonError("not_found", "item not found", 404);
  if (result.status === "changed") return jsonError("item_image_changed", "The item or reference image changed. Refresh and try again.", 409);
  return jsonError("item_reference_unavailable", "This reference photo couldn't be read. Replace it and try again.", 409);
}, { limit: "upload" });
