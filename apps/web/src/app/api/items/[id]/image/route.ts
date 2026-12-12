import { and, desc, eq } from "drizzle-orm";
import { db, images, items, jobs } from "@/server/db";
import { generateEntityImage, prepareItemImageGeneration, readItemReferenceImageId } from "@/server/images";
import { itemImageGenerateRequestSchema } from "@/contracts/images/item-references";
import { imageRenderRejection, jobCapRejection, jsonError, jsonOk, readBody, startJobAfterAdmission, withAuthorizedResource, loadOwnedItemImageResource, type ItemImageParams } from "@/server/api";

/** Latest image row for the item (newest first) — the studio polls this for status. */
export const GET = withAuthorizedResource<ItemImageParams, ItemImageParams>("item", loadOwnedItemImageResource, async (user, { id }, req) => {
  const [image] = await db()
    .select()
    .from(images)
    .where(and(eq(images.ownerId, user.id), eq(images.kind, "entity"), eq(images.entityKind, "item"), eq(images.entityId, id)))
    .orderBy(desc(images.createdAt))
    .limit(1);
  const referenceImageId = await readItemReferenceImageId({ itemId: id, ownerId: user.id });
  const jobId = req.nextUrl.searchParams.get("jobId");
  if (!jobId) return jsonOk({ image: image ?? null, referenceImageId });
  const [job] = await db().select({ status: jobs.status, payload: jobs.payload }).from(jobs).where(and(
    eq(jobs.id, jobId), eq(jobs.ownerId, user.id), eq(jobs.type, "entity_image"),
  )).limit(1);
  const payload = job?.payload as { entityKind?: unknown; entityId?: unknown; imageId?: unknown } | null | undefined;
  if (!job || payload?.entityKind !== "item" || payload.entityId !== id) {
    return jsonError("not_found", "image generation not found", 404);
  }
  let status: "pending" | "ready" | "failed" = "pending";
  if (job.status === "failed") status = "failed";
  if (job.status === "done") {
    const [item] = await db().select({ imageId: items.imageId }).from(items)
      .where(and(eq(items.id, id), eq(items.ownerId, user.id))).limit(1);
    status = typeof payload.imageId === "string" && payload.imageId === item?.imageId ? "ready" : "failed";
  }
  return jsonOk({ image: image ?? null, referenceImageId, job: { id: jobId, status } });
});

/**
 * Generate (or regenerate) the item's product image as a background
 * `entity_image` job (docs/images/pipelines/entity-images.md). Returns
 * immediately; the studio polls GET until the row leaves `pending`, and the
 * job survives client navigation.
 */
export const POST = withAuthorizedResource<ItemImageParams, ItemImageParams>(
  "item",
  loadOwnedItemImageResource,
  async (user, { id }, req) => {
    const [item] = await db().select({ imageId: items.imageId }).from(items)
      .where(and(eq(items.id, id), eq(items.ownerId, user.id))).limit(1);
    if (!item) return jsonError("not_found", "item not found", 404);
    let expectedReferenceImageId: string | null | undefined;
    if (req.body !== null) {
      const body = await readBody(req, itemImageGenerateRequestSchema);
      if (!body.ok) return body.response;
      expectedReferenceImageId = body.value.expectedReferenceImageId;
    }
    const prepared = await prepareItemImageGeneration({ itemId: id, ownerId: user.id, expectedReferenceImageId });
    if (!prepared.ok) return jsonError(prepared.code, prepared.message, 409);

    const sourceImageId = prepared.reference?.source.id ?? null;
    const job = await startJobAfterAdmission({
      type: "entity_image",
      ownerId: user.id,
      activeDedupeKey: `item_image:${id}`,
      payload: { entityKind: "item", entityId: id, sourceImageId },
      run: async () => ({ imageId: await generateEntityImage({
        entityKind: "item", entityId: id, userId: user.id, expectedItemImageId: item.imageId,
        ...(prepared.reference ? { itemReference: prepared.reference } : {}),
      }) }),
    }, () => imageRenderRejection(user, req));
    if (!job.ok) {
      if ("admission" in job) return job.admission;
      if ("admissionPending" in job) return jsonError("item_image_busy", "An image is already being prepared for this item. Try again shortly.", 409);
      return jobCapRejection(job, user, req);
    }
    if (!job.inserted) {
      const [existing] = await db().select({ payload: jobs.payload }).from(jobs)
        .where(and(eq(jobs.id, job.jobId), eq(jobs.ownerId, user.id))).limit(1);
      const active = existing?.payload as { sourceImageId?: unknown } | undefined;
      if (!active || active.sourceImageId !== sourceImageId) {
        return jsonError("item_image_busy", "An image is already being generated for this item. Try again after it finishes.", 409);
      }
    }
    return jsonOk({ jobId: job.jobId, status: "pending" }, 202);
  },
  { limit: "image_generate" },
);
