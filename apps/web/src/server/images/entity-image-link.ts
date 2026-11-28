import { and, eq, isNull } from "drizzle-orm";
import { images, items, locations } from "../db";
import { imageMeta, type ImageRow, type ImageRowExecutor } from "./asset-storage";
import { linkImportedProviderTask } from "./image-provider-tasks";

/** Public-safe markers: neither is a provider receipt or an upstream identifier. */
export const ENTITY_IMAGE_PREVIOUS = "entityImagePreviousId";
export const ENTITY_WIRO_NOT_SENT = "entityWiroNotSent";

/** The existing pointer at reservation is the only pointer this attempt may replace. */
export async function linkWiroEntityImage(tx: ImageRowExecutor, asset: ImageRow, recovering = false): Promise<boolean> {
  const { entityId, entityKind, ownerId, id } = asset;
  const previous = imageMeta(asset.meta)[ENTITY_IMAGE_PREVIOUS];
  if (asset.kind !== "entity" || !entityId || (entityKind !== "item" && entityKind !== "location") ||
    (previous !== null && typeof previous !== "string")) return false;
  if (!recovering) {
    const [ready] = await tx.select({ id: images.id }).from(images)
      .where(and(eq(images.id, id), eq(images.ownerId, ownerId), eq(images.status, "ready")))
      .limit(1).for("update");
    if (!ready) return false;
  }
  const update = entityKind === "item"
    ? await tx.update(items).set({ imageId: id }).where(and(
      eq(items.id, entityId), eq(items.ownerId, ownerId),
      previous === null ? isNull(items.imageId) : eq(items.imageId, previous),
    )).returning({ id: items.id })
    : await tx.update(locations).set({ imageId: id }).where(and(
      eq(locations.id, entityId), eq(locations.ownerId, ownerId),
      previous === null ? isNull(locations.imageId) : eq(locations.imageId, previous),
    )).returning({ id: locations.id });
  if (!update.length) return false;
  // Commit publication and cleanup authority together. Maintenance cannot
  // delete provider files during a crash between durable file/pointer writes.
  await linkImportedProviderTask(tx, id, ownerId, id);
  return true;
}
