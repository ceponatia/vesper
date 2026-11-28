import { and, desc, eq, isNull, or, sql } from "drizzle-orm";
import { db, images, items, locations } from "../db";
import { createImageAsset, imageMeta, type CreateImageAssetOptions, type ImageRow, type ImageRowExecutor } from "./asset-storage";
import { linkImportedProviderTask, WIRO_SUBMISSION_STARTED } from "./image-provider-tasks";
import { paidOutputOffer } from "./paid-output";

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

type EntityReservation =
  | { kind: "missing" }
  | { kind: "reserved"; asset: ImageRow }
  | { kind: "prior"; asset: ImageRow; currentPointer: string | null };

/** Serialize only the short admission, not provider I/O. Preserve prior paid work even if the default changed. */
export async function reserveEntityImage(input: { entityKind: "item" | "location"; entityId: string; userId: string }, request: CreateImageAssetOptions, wiro: boolean): Promise<EntityReservation> {
  const table = input.entityKind === "item" ? items : locations;
  return db().transaction(async (tx): Promise<EntityReservation> => {
    const [entity] = await tx.select({ imageId: table.imageId }).from(table)
      .where(and(eq(table.id, input.entityId), eq(table.ownerId, input.userId))).limit(1).for("update");
    if (!entity) return { kind: "missing" };
    const [prior] = await tx.select().from(images).where(and(
      eq(images.ownerId, input.userId), eq(images.kind, "entity"),
      eq(images.entityKind, input.entityKind), eq(images.entityId, input.entityId),
      or(eq(images.status, "pending"), sql`(${images.meta} -> ${ENTITY_IMAGE_PREVIOUS}::text) IS NOT NULL`),
    )).orderBy(desc(images.createdAt), desc(images.id)).limit(1);
    const meta = imageMeta(prior?.meta);
    if (prior && ((prior.status === "pending" && (wiro || ENTITY_IMAGE_PREVIOUS in meta)) ||
      (prior.status === "ready" && prior.id !== entity.imageId && meta[ENTITY_IMAGE_PREVIOUS] === entity.imageId) ||
      (prior.status === "failed" && meta[WIRO_SUBMISSION_STARTED] === true &&
        meta[ENTITY_WIRO_NOT_SENT] !== true && paidOutputOffer(prior).state !== "withdrawn"))) {
      return { kind: "prior", asset: prior, currentPointer: entity.imageId };
    }
    const asset = await createImageAsset(wiro
      ? { ...request, meta: { ...request.meta, [ENTITY_IMAGE_PREVIOUS]: entity.imageId } }
      : request, tx);
    return { kind: "reserved", asset };
  });
}
