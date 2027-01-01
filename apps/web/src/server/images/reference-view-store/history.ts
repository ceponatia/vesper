import { and, asc, desc, eq, inArray, isNotNull, lt } from "drizzle-orm";
import { parseOrNull } from "@/lib/parse";
import {
  REFERENCE_VIEW_GENERATION_VERSION,
  referenceViewBodySetMoved,
  referenceViewHistoryVerdict,
  referenceViewFeedbackSchema,
  type ReferenceView,
  type ReferenceViewHistoryEntry,
} from "@/contracts";
import { characterReferenceViews, db } from "../../db";
import { referenceViewReplacementBusy } from "./leases";
import {
  type ReferenceViewRow,
  planIncludes,
  approvedUpstreamLineageId,
  readAcceptedPortrait,
  readReferenceViewCharacter,
  type AcceptedPortraitSource,
  readAcceptedPortraitSource,
  readViewImageStatuses,
  getReferenceViewSet,
} from "./sheet";

// Describe retained attempts and collect asset pointers without deleting history.

/** Shared with the sweep; restoration eligibility expires even before a delayed sweep runs. */
export const REFERENCE_VIEW_RETENTION_MS = 7 * 24 * 60 * 60_000;

/**
 * Why a retained attempt cannot be restored, or null when it can.
 *
 * `approvedUpstreamId` is the lineage of the slot's upstream approved current attempt right
 * now: an attempt rendered from an upstream view is compatible only with that
 * same view, exactly as it is only compatible with the portrait it came from —
 * restoring it beside a different upstream would install a candidate that
 * already reads stale. `currentBodyReferenceSet` is the character's body-image
 * set right now, for the same reason: a rendered attempt is compatible only
 * with the set it was rendered against.
 */
export function restoreUnavailable(
  row: ReferenceViewRow,
  source: AcceptedPortraitSource,
  busy: boolean,
  eligible: boolean,
  approvedUpstreamId: string | null,
  currentBodyReferenceSet: string | null,
): ReferenceViewHistoryEntry["restoreUnavailable"] {
  if (!eligible) return "ineligible";
  if (row.current) return "current";
  if (row.updatedAt.getTime() < Date.now() - REFERENCE_VIEW_RETENTION_MS) return "expired";
  if (!row.imageId || !row.method) return "unavailable";
  if (!source.ok || row.sourceImageId !== source.imageId || row.sourceContentHash !== source.contentHash ||
      row.generationVersion !== REFERENCE_VIEW_GENERATION_VERSION ||
      (row.upstreamViewId !== null && row.upstreamViewId !== approvedUpstreamId) ||
      referenceViewBodySetMoved({ method: row.method, bodyReferenceSet: row.bodyReferenceSet, currentBodyReferenceSet })) {
    return "incompatible";
  }
  if (busy) return "busy";
  return null;
}

/**
 * One slot's attempts as the studio's history list reads them, newest first —
 * every image the slot has produced, rendered and uploaded alike, each with the
 * ruling the owner gave it.
 *
 * Owner-scoped through the CHARACTER, exactly as {@link getReferenceViewSet} is,
 * and refused the same way: a character that is not this owner's reads as a
 * character with no history rather than as an error, keeping the not-yours ≡
 * gone indistinguishability every character surface holds. A character with no
 * accepted portrait still has a history — the sheet's rows outlive the pointer.
 *
 * Two filters, and both mean "there is nothing to look at": a row with no
 * `image_id` never produced bytes or had them collected by the retention sweep,
 * and a row whose asset is not `ready` points at a file that was reserved and
 * never written — which is what a failed render's link is: its failed row,
 * kept so a paid output can be recovered (`failReferenceView`). The list is
 * evidence for a wording comparison; a row with no picture is not evidence.
 *
 * The first filter is the query's, and there is no row cap on top of it: the
 * retention sweep is the list's ONLY bound, and the studio states that bound in
 * words. A window of N attempts would be a second, unstated bound — a slot that
 * spent N attempts on refused `bare` renders would read as empty while an older
 * approved image still sat within the window with its bytes intact.
 */
export async function referenceViewHistoryEntries(
  characterId: string,
  ownerId: string,
  view: ReferenceView,
): Promise<readonly ReferenceViewHistoryEntry[]> {
  const accepted = await readAcceptedPortrait(characterId, ownerId);
  if (accepted === undefined) return [];

  const rows = await db()
    .select()
    .from(characterReferenceViews)
    .where(
      and(
        eq(characterReferenceViews.characterId, characterId),
        eq(characterReferenceViews.angleId, view.angle),
        eq(characterReferenceViews.wardrobe, view.wardrobe),
        isNotNull(characterReferenceViews.imageId),
      ),
    )
    .orderBy(desc(characterReferenceViews.createdAt));
  const statuses = await readViewImageStatuses(rows);
  const source = await readAcceptedPortraitSource(characterId, ownerId);
  const busy = await referenceViewReplacementBusy(characterId, ownerId, view);
  const character = await readReferenceViewCharacter(characterId, ownerId, db());
  if (character === undefined) return [];
  const eligible = planIncludes(character.plan, view);
  const approvedUpstream = approvedUpstreamLineageId(await getReferenceViewSet(characterId, ownerId), view);

  return rows.flatMap((row) => {
    const imageId = row.imageId;
    if (imageId === null || statuses.get(imageId) !== "ready") return [];
    return [
      {
        id: row.id,
        imageId,
        method: row.method,
        verdict: referenceViewHistoryVerdict(row),
        feedback: parseOrNull(referenceViewFeedbackSchema, row.feedback),
        restoreUnavailable: restoreUnavailable(row, source, busy, eligible, approvedUpstream, character.bodySetFor(view)),
        current: row.current,
        createdAt: row.createdAt.toISOString(),
        reviewedAt: row.reviewedAt === null ? null : row.reviewedAt.toISOString(),
        generationVersion: row.generationVersion,
        sourceImageId: row.sourceImageId,
      },
    ];
  });
}

/**
 * Retired rows whose assets have outlived their diagnostic window — the sweep's
 * input. Never a `current` row, whatever its status: a stale or failed current
 * row is what the studio is showing the owner right now.
 */
export async function retiredReferenceViewAssets(before: Date, limit: number): Promise<readonly ReferenceViewRow[]> {
  return db()
    .select()
    .from(characterReferenceViews)
    .where(
      and(
        eq(characterReferenceViews.current, false),
        isNotNull(characterReferenceViews.imageId),
        lt(characterReferenceViews.updatedAt, before),
      ),
    )
    .orderBy(asc(characterReferenceViews.updatedAt))
    .limit(limit);
}

/** Drop the collected assets' pointers. The rows stay: they are the slot's history. */
export async function clearReferenceViewAssetPointers(viewIds: readonly string[]): Promise<void> {
  if (viewIds.length === 0) return;
  await db()
    .update(characterReferenceViews)
    .set({ imageId: null })
    .where(inArray(characterReferenceViews.id, [...viewIds]));
}
