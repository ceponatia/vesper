import { and, eq, isNull } from "drizzle-orm";
import { newId } from "@/lib/ids";
import { db, images, items } from "../db";
import { unlinkImageFile } from "./asset-deletion";
import {
  discardStagedWebp,
  imageMeta,
  lockImageStorageOwner,
  lockNewImageStorageInstall,
  promoteStagedWebp,
  readImageBytes,
  stageEncodedImage,
  stageWebp,
  type ImageRowExecutor,
  type ImageStorageQuotaDecision,
} from "./asset-storage";
import { absoluteImagePath, imageRelativePath } from "./paths";
import { decodeDataUrl, prepareReusableImageRaster } from "./upload";

interface ItemOwner {
  itemId: string;
  ownerId: string;
}

function ownedItem({ itemId, ownerId }: ItemOwner) {
  return and(eq(items.id, itemId), eq(items.ownerId, ownerId));
}

function itemSource({ itemId, ownerId }: ItemOwner) {
  return and(eq(images.kind, "item_reference"), eq(images.ownerId, ownerId),
    isNull(images.entityKind), eq(images.entityId, itemId));
}

/** A failed/missing file remains a selected source until it is removed or replaced, never silent text fallback. */
async function itemReferenceRow(executor: ImageRowExecutor, owner: ItemOwner, lock = false) {
  const query = executor.select({
    id: images.id, ownerId: images.ownerId, path: images.path, status: images.status, bytes: images.bytes, meta: images.meta,
  }).from(images).where(itemSource(owner)).limit(1);
  const [row] = await (lock ? query.for("update") : query);
  return row ?? null;
}

export async function readItemReferenceImageId(owner: ItemOwner): Promise<string | null> {
  return (await itemReferenceRow(db(), owner))?.id ?? null;
}

export interface ItemReferenceSnapshot {
  id: string;
  buffer: Buffer;
}

export async function captureItemReference(
  owner: ItemOwner,
  expectedId?: string | null,
): Promise<{ status: "ready"; reference: ItemReferenceSnapshot | null } | { status: "changed" | "unavailable" }> {
  const row = await itemReferenceRow(db(), owner);
  if (expectedId !== undefined && expectedId !== (row?.id ?? null)) return { status: "changed" as const };
  if (!row) return { status: "ready", reference: null };
  const buffer = row.status === "ready" ? await readImageBytes(row) : null;
  if (!buffer || row.bytes <= 0 || buffer.length !== row.bytes) return { status: "unavailable" };
  // Bytes are captured before the background work starts. Later edits cannot
  // substitute another photo, and removal does not cancel an admitted render.
  return { status: "ready", reference: { id: row.id, buffer } };
}

type WriteResult =
  | { status: "written"; referenceImageId: string | null }
  | { status: "not_found" | "changed" }
  | { status: "quota"; quota: ImageStorageQuotaDecision }
  | { status: "rejected"; error: string };

export async function uploadItemReference(
  input: ItemOwner & { dataUrl: string; expectedImageId: string | null },
): Promise<WriteResult> {
  const decoded = decodeDataUrl(input.dataUrl);
  if (!decoded) return { status: "rejected", error: "Choose a valid PNG, JPEG, WebP, or AVIF image." };
  const raster = await prepareReusableImageRaster(decoded.buffer);
  if (!raster.ok) return { status: "rejected", error: raster.error };

  const id = newId();
  const path = imageRelativePath(input.ownerId, id);
  const stored = { id, ownerId: input.ownerId, path };
  const stage = await stageWebp(absoluteImagePath(stored), raster.buffer);
  try {
    const result = await db().transaction(async (tx) => {
      // Shared lock order: owner storage budget, then owned item/old asset.
      // Decode/encode is already complete. Only a fully stored image is attached.
      await lockImageStorageOwner(tx, input.ownerId);
      const [item] = await tx.select({ id: items.id }).from(items).where(ownedItem(input)).limit(1).for("update");
      if (!item) return { status: "not_found" as const };
      const current = await itemReferenceRow(tx, input, true);
      if ((current?.id ?? null) !== input.expectedImageId) return { status: "changed" as const };
      const quota = await lockNewImageStorageInstall(tx, input.ownerId, "item_reference", stage.bytes, current?.bytes);
      if (!quota.allowed) return { status: "quota" as const, quota };
      const [removed] = current
        // Only item references can reach here; they are never identity-pack inputs.
        ? await tx.delete(images).where(and(itemSource(input), eq(images.id, current.id)))
            .returning({ id: images.id, ownerId: images.ownerId, path: images.path })
        : [];
      await promoteStagedWebp(stage);
      await tx.insert(images).values({
        // No public-entity discriminator, even for readers running the
        // previous app version while the release rolls out.
        ...stored, kind: "item_reference", entityId: input.itemId, status: "ready",
        bytes: stage.bytes, prompt: "Uploaded item reference",
        meta: { source: "upload", width: stage.width, height: stage.height, bytes: stage.bytes },
      });
      return { status: "written" as const, removed };
    });
    if (result.status !== "written") return result;
    // If unlink fails or the process exits after commit, the asset sweep
    // recognizes the old file as orphaned.
    if (result.removed) await unlinkImageFile(result.removed);
    return { status: "written", referenceImageId: id };
  } finally {
    // If commit status is uncertain, do NOT unlink a promoted canonical file;
    // uncommitted canonical files are recovered by the existing orphan sweep.
    await discardStagedWebp(stage);
  }
}

export async function removeItemReference(input: ItemOwner & { expectedImageId: string }): Promise<WriteResult> {
  const removal = await db().transaction(async (tx) => {
    const [item] = await tx.select({ id: items.id }).from(items).where(ownedItem(input)).limit(1).for("update");
    if (!item) return { status: "not_found" as const };
    const [removed] = await tx.delete(images)
      .where(and(itemSource(input), eq(images.id, input.expectedImageId)))
      .returning({ id: images.id, ownerId: images.ownerId, path: images.path });
    return removed ? { status: "written" as const, removed } : { status: "changed" as const };
  });
  if (removal.status !== "written") return removal;
  await unlinkImageFile(removal.removed);
  return { status: "written", referenceImageId: null };
}


type PublishResult =
  | { status: "published"; imageId: string }
  | { status: "not_found" | "changed" | "unavailable" }
  | { status: "quota"; quota: ImageStorageQuotaDecision };

export async function installItemReferenceAsImage(
  input: ItemOwner & { expectedReferenceImageId: string; expectedItemImageId: string | null },
): Promise<PublishResult> {
  const source = await itemReferenceRow(db(), input);
  if (source?.id !== input.expectedReferenceImageId) return { status: "changed" };
  const buffer = source.status === "ready" ? await readImageBytes(source) : null;
  if (!buffer || source.bytes <= 0 || buffer.length !== source.bytes) return { status: "unavailable" };

  const id = newId();
  const path = imageRelativePath(input.ownerId, id);
  const stored = { id, ownerId: input.ownerId, path };
  // Upload already decoded, bounded and normalized these bytes to WebP. Keep an
  // independent, byte-for-byte copy with a new public-capable identity.
  const stage = await stageEncodedImage(absoluteImagePath(stored), buffer);
  const { width, height } = imageMeta(source.meta);
  try {
    return await db().transaction(async (tx): Promise<PublishResult> => {
      await lockImageStorageOwner(tx, input.ownerId);
      const [item] = await tx.select({ imageId: items.imageId }).from(items).where(ownedItem(input)).limit(1).for("update");
      if (!item) return { status: "not_found" };
      const current = await itemReferenceRow(tx, input, true);
      if (item.imageId !== input.expectedItemImageId || current?.id !== source.id) return { status: "changed" };
      if (current.status !== "ready" || current.bytes !== stage.bytes) return { status: "unavailable" };
      const quota = await lockNewImageStorageInstall(tx, input.ownerId, "entity", stage.bytes);
      if (!quota.allowed) return { status: "quota", quota };
      await promoteStagedWebp(stage);
      await tx.insert(images).values({
        ...stored, kind: "entity", entityKind: "item", entityId: input.itemId, status: "ready",
        bytes: stage.bytes, prompt: "Uploaded item image",
        // No source reference ID on the published asset, even in metadata.
        meta: { source: "item_photo", width, height, bytes: stage.bytes },
      });
      await tx.update(items).set({ imageId: id }).where(ownedItem(input));
      return { status: "published", imageId: id };
    });
  } finally {
    await discardStagedWebp(stage);
  }
}
