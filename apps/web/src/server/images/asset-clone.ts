import { and, eq, notInArray } from "drizzle-orm";
import { db, images } from "../db";
import { newId } from "@/lib/ids";
import { log } from "@/server/log";
import { absoluteImagePath, imageRelativePath } from "./paths";
import {
  discardStagedWebp,
  type ImageEntityKind,
  HIDDEN_IMAGE_KINDS,
  PRIVATE_LIBRARY_INPUT_KINDS,
  lockNewImageStorageInstall,
  promoteStagedWebp,
  stageStoredImageCopy,
  UNSHAREABLE_IMAGE_KINDS,
} from "./asset-storage";

/**
 * Duplicate a shareable entity's ready images into a new owner's storage for a
 * clone (the world-instances image policy). Each source image gets a
 * fresh row owned by `dstOwnerId`, pointed at `dstEntityId`, with the file
 * **copied** (not shared) so the clone is fully self-contained — deleting the
 * source can never strip the copy's art. `sourceImageId` records provenance.
 * Returns old→new image-id map so callers can remap avatar/cover references.
 * An image that fails to copy or exact-byte storage admission is skipped
 * (degraded, never throws).
 *
 * `HIDDEN_IMAGE_KINDS` never travels: an identity face crop is derived state, and
 * the destination character derives its OWN pack from its own copied portrait
 * once that row is ready. Cloning one would hand the destination a crop whose pack row — the
 * only authority for whether it may be used at all — did not come with it.
 *
 * Chat content (`CHAT_PRIVATE_IMAGE_KINDS`) never travels ACROSS accounts
 * (#436): a chat scene or selfie is filed under the chat's primary character,
 * but it is the author's conversation, not part of the character they
 * published. The kind decides, so a scene whose chat was deleted (`chat_id`
 * already NULL) stays behind too; a cross-account clone subtracts
 * `UNSHAREABLE_IMAGE_KINDS`. An owner duplicating their OWN character
 * (`srcOwnerId === dstOwnerId`) shares nothing with anyone, so it keeps the
 * self-duplicate behavior and subtracts only `HIDDEN_IMAGE_KINDS`. A copied
 * scene keeps kind `scene`, so it stays owner-only even if the copy is later
 * published.
 */
export async function cloneEntityImages(
  entityKind: ImageEntityKind,
  srcEntityId: string,
  srcOwnerId: string,
  dstEntityId: string,
  dstOwnerId: string,
): Promise<Map<string, string>> {
  const excludedKinds = srcOwnerId === dstOwnerId
    ? [...HIDDEN_IMAGE_KINDS, ...PRIVATE_LIBRARY_INPUT_KINDS]
    : UNSHAREABLE_IMAGE_KINDS;
  const rows = await db()
    .select()
    .from(images)
    .where(
      and(
        eq(images.ownerId, srcOwnerId),
        eq(images.entityKind, entityKind),
        eq(images.entityId, srcEntityId),
        eq(images.status, "ready"),
        notInArray(images.kind, [...excludedKinds]),
      ),
    );
  const idMap = new Map<string, string>();
  for (const src of rows) {
    const newImageId = newId();
    const relative = imageRelativePath(dstOwnerId, newImageId);
    const absoluteDst = absoluteImagePath({ id: newImageId, ownerId: dstOwnerId, path: relative });
    let staged: Awaited<ReturnType<typeof stageStoredImageCopy>> | null = null;
    try {
      const candidate = await stageStoredImageCopy(absoluteImagePath(src), absoluteDst);
      staged = candidate;
      const installed = await db().transaction(async (tx) => {
        const quota = await lockNewImageStorageInstall(tx, dstOwnerId, src.kind, candidate.bytes);
        if (!quota.allowed) return { status: "quota" as const, quota };

        await promoteStagedWebp(candidate);
        const [inserted] = await tx
          .insert(images)
          .values({
            id: newImageId,
            ownerId: dstOwnerId,
            kind: src.kind,
            entityKind,
            entityId: dstEntityId,
            path: relative,
            prompt: src.prompt,
            sourceImageId: src.id,
            status: "ready",
            bytes: candidate.bytes,
            meta: src.meta,
          })
          .returning({ id: images.id });
        if (inserted === undefined) throw new Error("clone image insert returned no row");
        return { status: "installed" as const, id: inserted.id };
      });

      if (installed.status === "installed") {
        idMap.set(src.id, installed.id);
      } else {
        log.warn("images", "clone image exceeds destination storage quota; skipping", {
          imageId: src.id,
          ownerId: dstOwnerId,
          limit: installed.quota.limit,
          used: installed.quota.used,
          bytes: candidate.bytes,
        });
      }
    } catch (err) {
      log.warn("images", "clone image copy failed; skipping", {
        imageId: src.id,
        error: err instanceof Error ? err.message : String(err),
      });
    } finally {
      if (staged !== null) {
        try {
          await discardStagedWebp(staged);
        } catch (error) {
          log.warn("images", "clone image staging cleanup failed; the sweep will collect it", {
            imageId: src.id,
            error: error instanceof Error ? error.message : String(error),
          });
        }
      }
    }
  }
  return idMap;
}
