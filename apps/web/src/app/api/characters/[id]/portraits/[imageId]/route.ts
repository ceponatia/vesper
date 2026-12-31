import { and, eq } from "drizzle-orm";
import { characters, db, images } from "@/server/db";
import { deleteOwnedImage, invalidateIdentityPackForSource, PORTRAIT_IMAGE_KINDS } from "@/server/images";
import { jsonError, jsonOk, withAuthorizedResource } from "@/server/api";
import { findOwnedCharacter } from "../../owned";
import { findPortrait } from "../owned";
import { toOwnerPortrait } from "../portrait-response";

type Params = { id: string; imageId: string };

type OwnedCharacter = NonNullable<Awaited<ReturnType<typeof findOwnedCharacter>>>;

/**
 * A portrait is addressed as a CHILD — `(parent character, image)` — so the
 * parent is authorized by the wrapper and the child by `findPortrait`, which is
 * owner-scoped, entity-scoped and kind-scoped in one query. Both halves stay:
 * the wrapper is what `pnpm lint:authz` requires of a resource-ID route, and the
 * lookup is what keeps a hidden `identity_face_crop` out of a studio route.
 */
const ownedCharacter = async (user: { id: string }, params: Params) =>
  (await findOwnedCharacter(params.id, user.id)) ?? null;

export const GET = withAuthorizedResource<Params, OwnedCharacter>(
  "character",
  ownedCharacter,
  async (user, _character, _req, ctx) => {
    const { id, imageId } = await ctx.params;
    const row = await findPortrait(user.id, id, imageId);
    if (!row) return jsonError("not_found", "portrait not found", 404);
    return jsonOk({ image: toOwnerPortrait(row) });
  },
);

export const DELETE = withAuthorizedResource<Params, OwnedCharacter>(
  "character",
  ownedCharacter,
  async (user, _character, _req, ctx) => {
    const { id, imageId } = await ctx.params;
    const row = await findPortrait(user.id, id, imageId);
    if (!row) return jsonError("not_found", "portrait not found", 404);

    // Retire the Library identity even when a world retains this image.
    await invalidateIdentityPackForSource({ sourceImageIds: [imageId] }).catch(() => undefined);
    // a deleted canonical portrait leaves the character avatar-less, never dangling;
    // owner predicate direct, not just via findPortrait
    await db()
      .update(characters)
      .set({ avatarImageId: null })
      .where(and(eq(characters.id, id), eq(characters.ownerId, user.id), eq(characters.avatarImageId, imageId)));
    // Independently guarded: deleting the ACCEPTED portrait leaves the character
    // with no identity source (both accepted columns go together), while
    // deleting a candidate it never accepted leaves the accepted one alone.
    await db()
      .update(characters)
      .set({ acceptedAvatarImageId: null, acceptedAt: null })
      .where(
        and(eq(characters.id, id), eq(characters.ownerId, user.id), eq(characters.acceptedAvatarImageId, imageId)),
      );
    const removed = await deleteOwnedImage(imageId, user.id, { kinds: PORTRAIT_IMAGE_KINDS });
    if (!removed) {
      // A saved revision pins the bytes. Retire the Library and Gallery
      // listing now, then let the final world release the retained avatar.
      await db().update(images).set({ entityKind: "world", entityId: null, kind: "avatar" })
        .where(and(eq(images.ownerId, user.id), eq(images.id, imageId), eq(images.kind, row.kind),
          eq(images.entityKind, "character"), eq(images.entityId, id)));
    }
    return jsonOk({ ok: true });
  },
);
