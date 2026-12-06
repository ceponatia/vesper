import fs from "node:fs/promises";
import { eq } from "drizzle-orm";
import { SCENE_POSE_UPLOAD_SOURCE } from "@/contracts/images/image-generator-upload";
import { db, images } from "@/server/db";
import { absoluteImagePath, imageMeta, isShareableImageKind, storedImageFormat, type ImageRow } from "@/server/images";
import { isPublicEntityImage, jsonError, withAuthorizedResource } from "@/server/api";

type Params = { id: string };

interface ServableImage {
  row: ImageRow;
  entityIsPublic: boolean;
}

/**
 * Serve an image asset from data/ (docs/images/asset-registry.md). Owner-only
 * by default; on
 * the preview/copy path a **public-entity** image is viewable cross-owner —
 * but only when the image and the public entity it names share an owner
 * (`row.ownerId`), so unverified
 * polymorphic metadata can never widen one account's asset. Cache policy follows
 * that split (security Cluster I3): public entities get a shared-cacheable
 * policy, owner-only images stay `private` so a shared cache never serves one
 * user's asset to another. Content is immutable per id; missing or non-ready
 * rows are 404s (treated as not-found cross-owner).
 *
 * `HIDDEN_IMAGE_KINDS` is excluded from the public widening entirely: an identity
 * face crop hangs off the character like any other entity image, so publishing
 * that character would otherwise publish the crop with it (invariant 4 — a hidden
 * crop never crosses an owner boundary). Its OWNER still reads it here, which is
 * how the crop editor displays it, and the `private` cache policy follows.
 *
 * Chat content (`CHAT_PRIVATE_IMAGE_KINDS` — scenes, selfies, look/place anchors,
 * uploads) is excluded the same way (#436): a chat scene is filed under the
 * chat's primary character, and publishing that character must not publish the
 * conversation's pictures. The kind decides, not `chat_id`, so a scene whose chat
 * was deleted (`chat_id` SET NULL) stays owner-only too. Both halves come from
 * `isShareableImageKind`.
 */
export const GET = withAuthorizedResource<Params, ServableImage>(
  "image",
  async (user, params) => {
    const [row] = await db().select().from(images).where(eq(images.id, params.id)).limit(1);
    if (!row || row.status !== "ready") return null;
    const entityIsPublic =
      isShareableImageKind(row.kind) && (await isPublicEntityImage(row.entityKind, row.entityId, row.ownerId));
    if (row.ownerId !== user.id && !entityIsPublic) return null;
    return { row, entityIsPublic };
  },
  async (_user, { row, entityIsPublic }, req) => {
    let buffer: Buffer;
    try {
      buffer = await fs.readFile(absoluteImagePath(row));
    } catch {
      return jsonError("not_found", "image file missing", 404); // sweep will mark the row failed
    }
    const format = storedImageFormat(row);
    return new Response(new Uint8Array(buffer), {
      status: 200,
      headers: {
        "Content-Type": `image/${format}`,
        ...(format === "webp" ? {} : { "Content-Disposition": `inline; filename="${encodeURIComponent(row.id)}.${format}"` }),
        "Content-Length": String(buffer.byteLength),
        // A collection may outlive a deletion or visibility change. Its URL
        // gets a fresh authorization check rather than using the thumbnail's cache.
        "Cache-Control": req.nextUrl.searchParams.get("preview") === "live" ||
          row.kind === "item_reference" ||
          (row.kind === "generator_output" && imageMeta(row.meta)["source"] === SCENE_POSE_UPLOAD_SOURCE)
          ? "private, no-store"
          : `${entityIsPublic ? "public" : "private"}, max-age=31536000, immutable`,
      },
    });
  },
);
