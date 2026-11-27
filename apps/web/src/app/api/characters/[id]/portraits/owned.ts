import { and, desc, eq, inArray } from "drizzle-orm";
import { pinnedImageModelVersion } from "@vesper/image-system/catalog";
import { db, images } from "@/server/db";
import {
  PORTRAIT_IMAGE_KINDS,
  avatarReplayCheapEligibility,
  imageOutputRecoverable,
  resolveImageProfileForTask,
  type AvatarReplayEligibility,
  type AvatarReplaySourceRow,
} from "@/server/images";

/**
 * Owner-scoped portrait lookups for the studio routes — the sibling of
 * `characters/[id]/owned.ts` one level up (a portrait is addressed as a CHILD:
 * `(parent character, image)`, so both halves are predicates, never just the id).
 *
 * These were module-private inside their route files, which meant the
 * authorization matrix (`src/server/api/authz-matrix.int.test.ts`) could only
 * reproduce them — and a secure test copy can drift away from an insecure route
 * original. They live here so the route and the matrix run the SAME query.
 */

/**
 * What the portrait studio may address: the avatar and its variants. Scenes are
 * filed against the character too but belong to the Chat tab, and hidden identity
 * crops (`identity_face_crop`) belong to no user surface at all — a positive
 * allow-list is what keeps both out of every route below, including the mutating
 * ones. It is the shared `PORTRAIT_IMAGE_KINDS`, the same list `promoteVariant`
 * enforces, so the promote route (which does not resolve through here) refuses
 * exactly what the studio cannot show.
 */
const PORTRAIT_STUDIO_KINDS = PORTRAIT_IMAGE_KINDS;

/**
 * The single portrait behind `/api/characters/[id]/portraits/[imageId]`: the
 * image must be the caller's AND entity-linked to the parent character in the
 * URL AND a studio kind. `undefined` on a miss, which the routes surface as 404 —
 * a foreign id is never confirmed, and a real image id of the wrong kind or under
 * the wrong parent is just as much a miss as a nonexistent one.
 *
 * The kind guard matches `listOwnedPortraits` deliberately: the studio's
 * GET/DELETE routes resolve through here, and the promote route's
 * `promoteVariant` enforces the same `PORTRAIT_IMAGE_KINDS`, so anything the list
 * cannot show is also something they cannot read, delete, or promote to canonical.
 */
export async function findPortrait(ownerId: string, characterId: string, imageId: string) {
  const [row] = await db()
    .select()
    .from(images)
    .where(
      and(
        eq(images.id, imageId),
        eq(images.ownerId, ownerId),
        eq(images.entityKind, "character"),
        eq(images.entityId, characterId),
        inArray(images.kind, [...PORTRAIT_STUDIO_KINDS]),
      ),
    )
    .limit(1);
  return row;
}

/**
 * The studio list behind `GET /api/characters/[id]/portraits`, scoped to the
 * VIEWER's own images. `PORTRAIT_STUDIO_KINDS` only — character-chat scenes
 * (kind="scene") are filed against the character too, but belong to the Chat
 * tab, not the studio. The route pairs this with a `findOwnedCharacter` gate;
 * both halves are owner-scoped, so neither alone leaks a foreign roster.
 *
 * Each row carries `recoverable`: a failed render whose paid output can be
 * recovered onto it with no new render (`POST /api/images/[id]/recover`).
 */
export async function listOwnedPortraits(ownerId: string, characterId: string) {
  const rows = await db()
    .select()
    .from(images)
    .where(
      and(
        eq(images.ownerId, ownerId),
        eq(images.entityKind, "character"),
        eq(images.entityId, characterId),
        inArray(images.kind, [...PORTRAIT_STUDIO_KINDS]),
      ),
    )
    .orderBy(desc(images.createdAt));
  return rows.map((row) => ({ ...row, recoverable: imageOutputRecoverable(row) }));
}

/** The wire shape of one row's replay hint — `{ ok: true }` never carries the
 * seed itself: the studio only needs to know whether the menu item is live. */
export type AvatarReplayHint = { ok: true } | { ok: false; reason: string };
export type AvatarReplayMap = Record<string, AvatarReplayHint>;

/**
 * The CHEAP per-row same-composition hint the studio's Regenerate menu reads
 * (issue #248): seed recorded, and model/profile/version still what the
 * surface would resolve to today. A world-state change (appearance, wardrobe,
 * prompt) is undetectable without compiling a fresh program, so it is never
 * reported here — it surfaces only at request time, as the refused row's own
 * error text (never a silent fallback to a new variation).
 *
 * `modelId` is the studio's CURRENT profile-picker selection (the same stored
 * value `POST /avatar` resolves through) — omitted, it falls back to
 * `resolveImageProfileForTask`'s task default. Codex review round 1, finding
 * B: judging every row against the task default made a portrait rendered on
 * a non-default profile report `model_changed` even while that exact profile
 * was selected and a request-time retry would succeed; resolving against the
 * caller's actual selection makes the cheap hint agree with what a retry
 * right now would decide. The full eligibility check inside `generateAvatar`
 * still re-verifies everything against the request's own resolution
 * regardless of what this hint said.
 */
export async function avatarReplayMapForPortraits(
  rows: ReadonlyArray<AvatarReplaySourceRow>,
  ownerId: string,
  characterId: string,
  modelId?: string,
): Promise<AvatarReplayMap> {
  const resolved = await resolveImageProfileForTask("portrait", modelId);
  if (!resolved) return {};
  const current = {
    modelSlug: resolved.model.slug,
    profileId: resolved.profile.id,
    pinnedVersionId: pinnedImageModelVersion(resolved.model),
  };
  const map: AvatarReplayMap = {};
  for (const row of rows) {
    const eligibility: AvatarReplayEligibility = avatarReplayCheapEligibility({ source: row, ownerId, characterId, current });
    map[row.id] = eligibility.ok ? { ok: true } : { ok: false, reason: eligibility.reason };
  }
  return map;
}
