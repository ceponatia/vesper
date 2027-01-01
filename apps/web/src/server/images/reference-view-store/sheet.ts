import { and, eq, inArray } from "drizzle-orm";
import { parseOr, parseOrNull } from "@/lib/parse";
import { diag, type DiagnosticSink } from "@/contracts/diagnostics";
import {
  allReferenceViews,
  characterProfileSchema,
  emptyCharacterProfile,
  plannedReferenceViews,
  emptyReferenceViewSetSummary,
  projectReferenceViewSlots,
  referenceViewAngleIdSchema,
  referenceViewBodySetKey,
  referenceViewBuildsOnApproval,
  referenceViewDescendantBusy,
  referenceViewFeedbackSchema,
  referenceViewLineageId,
  referenceViewsReadyToBuild,
  referenceViewUpstream,
  referenceViewWardrobeSchema,
  sameReferenceView,
  type CharacterProfile,
  type ReferenceView,
  type ReferenceViewSetSummary,
  type ReferenceViewSlotFacts,
  type ReferenceViewSlotProjection,
  type ReferenceViewSlotRow,
  type ReferenceViewSummary,
} from "@/contracts";
import { characterReferenceViews, characters, db, images } from "../../db";
import { readImageBytes } from "../asset-storage";
import { paidOutputOffer } from "../paid-output";
import { currentSendableBodyReferences } from "../body-reference-store";
import { sourceContentHashOf } from "../identity-pack-store";
import { type ReferenceViewTransaction, type ReferenceViewExecutor, withReferenceViewLock } from "./lock";
import { slotKey, liveReferenceViewLeaseJobs, leasedSlots } from "./leases";
import { reconcileExpiredReferenceViewWork, reconcileLostReferenceViewFiles } from "./reconciliation";

// Read stored facts and assemble the sheet using the shared contract projection.

/** A row whose stored ids no longer resolve against the registry. Dropped, never guessed at. */
export const REFERENCE_VIEW_UNKNOWN = "images.reference_views.unknown_view";

export type ReferenceViewRow = typeof characterReferenceViews.$inferSelect;

export function planIncludes(plan: readonly ReferenceView[], view: ReferenceView): boolean {
  return plan.some((candidate) => candidate.angle === view.angle && candidate.wardrobe === view.wardrobe);
}

/**
 * The LINEAGE of the approved current attempt of the view this slot is built
 * from (`referenceViewLineageId`), or null — for a root view, and while that
 * upstream slot has none. Read off a projected sheet, so an upstream that is
 * itself stale (its own upstream moved) answers null exactly as the projection
 * says, and a restored copy answers as the attempt it copies.
 */
export function approvedUpstreamLineageId(set: ReferenceViewSetSummary, view: ReferenceView): string | null {
  const upstream = referenceViewUpstream(view);
  if (upstream === null) return null;
  const summary = set.views.find((entry) => sameReferenceView(entry, upstream));
  return summary?.state === "approved" ? (summary.lineageId ?? summary.attemptId) : null;
}

/** The character's accepted portrait, or null when the character is not this owner's. */
export async function readAcceptedPortrait(characterId: string, ownerId: string, executor: ReferenceViewExecutor = db()): Promise<string | null | undefined> {
  const [row] = await executor
    .select({ acceptedAvatarImageId: characters.acceptedAvatarImageId })
    .from(characters)
    .where(and(eq(characters.id, characterId), eq(characters.ownerId, ownerId)))
    .limit(1);
  return row === undefined ? undefined : row.acceptedAvatarImageId;
}

/**
 * The views an accept or a build would actually render for this character — the
 * age gate applied to the stored profile.
 *
 * Exported because the accept route charges the daily budget for exactly this
 * count and the studio shows it on the button. Two counts derived separately
 * would drift, and the direction they drift in is billing for renders that were
 * never made.
 */
export async function plannedReferenceViewsForCharacter(
  characterId: string,
  ownerId: string,
  sink?: DiagnosticSink,
): Promise<readonly ReferenceView[]> {
  const plan = await readReferenceViewPlan(characterId, ownerId, db(), sink);
  return plan ?? [];
}

/** Read the age-gated plan on the caller's connection so writes can check it under the character lock. */
export async function readReferenceViewPlan(
  characterId: string,
  ownerId: string,
  executor: ReferenceViewExecutor,
  sink?: DiagnosticSink,
): Promise<readonly ReferenceView[] | undefined> {
  const profile = await readReferenceViewProfile(characterId, ownerId, executor, sink);
  return profile === undefined ? undefined : plannedReferenceViews(profile);
}

/** The owner's character profile, parsed, or undefined when the character is not theirs. */
async function readReferenceViewProfile(
  characterId: string,
  ownerId: string,
  executor: ReferenceViewExecutor,
  sink?: DiagnosticSink,
): Promise<CharacterProfile | undefined> {
  const [row] = await executor
    .select({ profile: characters.profile })
    .from(characters)
    .where(and(eq(characters.id, characterId), eq(characters.ownerId, ownerId)))
    .limit(1);
  if (row === undefined) return undefined;
  return parseOr(characterProfileSchema, row.profile ?? {}, emptyCharacterProfile(), sink, "characters.profile");
}

/**
 * The character facts every sheet question reads on the caller's connection:
 * the age-gated plan, and the body-image set each view would be rendered
 * against right now — the key of the sendable images routed to its wardrobe
 * (`referenceViewBodySetKey`), the same function the build records with. Both
 * are functions of the one stored profile, read once.
 */
export async function readReferenceViewCharacter(
  characterId: string,
  ownerId: string,
  executor: ReferenceViewExecutor,
  sink?: DiagnosticSink,
): Promise<{ plan: readonly ReferenceView[]; bodySetFor: (view: ReferenceView) => string | null } | undefined> {
  const profile = await readReferenceViewProfile(characterId, ownerId, executor, sink);
  if (profile === undefined) return undefined;
  const sendable = await currentSendableBodyReferences(characterId, profile, executor);
  return {
    plan: plannedReferenceViews(profile),
    bodySetFor: (view) => referenceViewBodySetKey(view.wardrobe, sendable),
  };
}

/**
 * The accepted portrait every attempt in the set derives from: its id, its row,
 * and the SHA-256 of the bytes actually on disk.
 *
 * Hashed rather than trusted by id, on `image_identity_packs.source_content_hash`'s
 * rule — a byte-level change invalidates the sheet even when the portrait looks
 * identical, and nothing may claim a derivation from bytes it did not read.
 *
 * Every refusal is a value: not this owner's character, nothing accepted, an
 * asset that is not `ready`, or bytes that would not read.
 */
export type AcceptedPortraitSource =
  | { ok: true; imageId: string; contentHash: string }
  | { ok: false; reason: "not_found" | "not_accepted" | "source_unreadable" };

export async function readAcceptedPortraitSource(characterId: string, ownerId: string, executor: ReferenceViewExecutor = db()): Promise<AcceptedPortraitSource> {
  const accepted = await readAcceptedPortrait(characterId, ownerId, executor);
  if (accepted === undefined) return { ok: false, reason: "not_found" };
  if (accepted === null) return { ok: false, reason: "not_accepted" };

  const [row] = await executor
    .select()
    .from(images)
    .where(and(eq(images.id, accepted), eq(images.ownerId, ownerId)))
    .limit(1);
  if (!row || row.status !== "ready") return { ok: false, reason: "source_unreadable" };
  const bytes = await readImageBytes(row);
  if (bytes === null) return { ok: false, reason: "source_unreadable" };
  return { ok: true, imageId: accepted, contentHash: sourceContentHashOf(bytes) };
}

/** Every current row for this character, whatever slot it belongs to. */
export async function currentReferenceViewRows(
  characterId: string,
  executor: ReferenceViewExecutor = db(),
): Promise<readonly ReferenceViewRow[]> {
  return executor
    .select()
    .from(characterReferenceViews)
    .where(and(eq(characterReferenceViews.characterId, characterId), eq(characterReferenceViews.current, true)));
}

/** One slot's current row, or undefined when the slot has never been built. */
export async function currentReferenceViewRow(
  characterId: string,
  view: ReferenceView,
  executor: ReferenceViewExecutor = db(),
): Promise<ReferenceViewRow | undefined> {
  const [row] = await executor
    .select()
    .from(characterReferenceViews)
    .where(
      and(
        eq(characterReferenceViews.characterId, characterId),
        eq(characterReferenceViews.angleId, view.angle),
        eq(characterReferenceViews.wardrobe, view.wardrobe),
        eq(characterReferenceViews.current, true),
      ),
    )
    .limit(1);
  return row;
}

/** The asset statuses of every image a set's rows point at, by image id. */
export async function readViewImageStatuses(
  rows: readonly ReferenceViewRow[],
  executor: ReferenceViewExecutor = db(),
): Promise<Map<string, string>> {
  const ids = [...new Set(rows.flatMap((row) => (row.imageId === null ? [] : [row.imageId])))];
  if (ids.length === 0) return new Map();
  const assets = await executor.select({ id: images.id, status: images.status }).from(images).where(inArray(images.id, ids));
  return new Map(assets.map((asset) => [asset.id, asset.status]));
}

/**
 * The image ids, among a sheet's failed rows' linked assets, that still offer a
 * paid output. A failed row's link is its failed render's own row
 * (`failReferenceView`), and nothing else carries an offer, so no other row is
 * read. Owner- and kind-scoped like every asset read here.
 */
async function readOfferedOutputs(
  rows: readonly ReferenceViewRow[],
  ownerId: string,
  executor: ReferenceViewExecutor,
): Promise<Set<string>> {
  const ids = [...new Set(rows.flatMap((row) => (row.status === "failed" && row.imageId !== null ? [row.imageId] : [])))];
  if (ids.length === 0) return new Set();
  const assets = await executor
    .select({ id: images.id, status: images.status, meta: images.meta })
    .from(images)
    .where(and(inArray(images.id, ids), eq(images.ownerId, ownerId), eq(images.kind, "reference_view")));
  return new Set(assets.flatMap((asset) => (paidOutputOffer(asset).state === "on_offer" ? [asset.id] : [])));
}

/** The facts one current row hands the sheet projection. */
function slotRowFacts(
  row: ReferenceViewRow,
  acceptedImageId: string | null,
  imageStatus: string | null,
  currentBodyReferenceSet: string | null,
  outputRecoverable: boolean,
): ReferenceViewSlotRow {
  return {
    attemptId: row.id,
    current: row.current,
    status: row.status,
    sourceImageId: row.sourceImageId,
    imageId: row.imageId,
    imageStatus,
    generationVersion: row.generationVersion,
    reviewedAt: row.reviewedAt,
    acceptedImageId,
    upstreamViewId: row.upstreamViewId,
    method: row.method,
    bodyReferenceSet: row.bodyReferenceSet,
    currentBodyReferenceSet,
    originAttemptId: row.originAttemptId,
    outputRecoverable,
  };
}

/** A slot nothing has been built in — what an unreachable lookup degrades to. */
function unbuiltSummary(view: ReferenceView, eligible: boolean): ReferenceViewSummary {
  return {
    angle: view.angle,
    wardrobe: view.wardrobe,
    state: eligible ? "missing" : "ineligible",
    attemptId: null,
    reviewRevision: 0,
    feedback: null,
    imageId: null,
    method: null,
    reviewedAt: null,
    failureCode: null,
    failureMessage: null,
    updatedAt: null,
    consumable: false,
    waitingOn: null,
    approvalBuilds: [],
    uploadBuilds: [],
    lineageId: null,
    downstreamBuilding: false,
    recoverable: false,
  };
}

/**
 * Every slot of the sheet as one summary each, in registry order.
 *
 * The states come from ONE projection over the whole sheet
 * (`projectReferenceViewSlots`), because a slot's staleness reads its
 * upstream's projected answer; and each slot's disclosed builds come from the
 * same projection with that slot's approval assumed, so the Approve control's
 * count is the rule the review route charges by.
 */
function projectSheet(input: {
  bySlot: ReadonlyMap<string, ReferenceViewRow>;
  statuses: ReadonlyMap<string, string>;
  /** The failed rows' linked assets that still offer a paid output (`readOfferedOutputs`). */
  offered: ReadonlySet<string>;
  acceptedImageId: string | null;
  eligible: ReadonlySet<string>;
  /** Each view's body-image set now — what its rendered row is compared against. */
  bodySetFor: (view: ReferenceView) => string | null;
  /** The slots building right now — leased by a live job, or holding a pending attempt. */
  building: readonly ReferenceView[];
}): ReferenceViewSummary[] {
  const facts: ReferenceViewSlotFacts[] = allReferenceViews().map((view) => {
    const row = input.bySlot.get(slotKey(view));
    const imageStatus = row === undefined || row.imageId === null ? null : (input.statuses.get(row.imageId) ?? null);
    const outputRecoverable = row !== undefined && row.status === "failed" && row.imageId !== null && input.offered.has(row.imageId);
    return {
      view,
      eligible: input.eligible.has(slotKey(view)),
      row: row === undefined ? null : slotRowFacts(row, input.acceptedImageId, imageStatus, input.bodySetFor(view), outputRecoverable),
    };
  });
  const projected = projectReferenceViewSlots(facts);
  return facts.map((slot) => {
    const row = input.bySlot.get(slotKey(slot.view));
    const projection: ReferenceViewSlotProjection | undefined = projected.find((entry) => sameReferenceView(entry, slot.view));
    if (projection === undefined) return unbuiltSummary(slot.view, slot.eligible);
    return {
      angle: slot.view.angle,
      wardrobe: slot.view.wardrobe,
      state: projection.state,
      attemptId: row?.id ?? null,
      reviewRevision: row?.reviewRevision ?? 0,
      feedback: row === undefined ? null : parseOrNull(referenceViewFeedbackSchema, row.feedback),
      // The asset id rides even on a stale or rejected row: the studio shows the
      // owner what it is calling stale, which is the difference between a state
      // they can act on and one they have to take on faith. Never on a FAILED
      // row, whatever it projects: its link is its failed render's own row,
      // kept only so a paid output can be recovered, and nothing may draw or
      // consume it.
      imageId: row === undefined || row.status === "failed" ? null : row.imageId,
      method: row?.method ?? null,
      reviewedAt: row?.reviewedAt ? row.reviewedAt.toISOString() : null,
      failureCode: row?.failureCode ?? null,
      failureMessage: row?.failureMessage ?? null,
      updatedAt: row === undefined ? null : row.updatedAt.toISOString(),
      consumable: projection.consumable,
      waitingOn: projection.waitingOn,
      // Only an attempt the owner has not ruled on can be approved.
      // Approving publishes the attempt's lineage, so a restored copy of the
      // attempt a dependent was built from builds nothing for that dependent.
      approvalBuilds:
        projection.state === "unreviewed" && slot.row !== null
          ? referenceViewBuildsOnApproval(facts, { view: slot.view, attemptId: referenceViewLineageId(slot.row) })
          : [],
      // An upload installs a NEW approved attempt, which no stored row was
      // rendered from.
      uploadBuilds: slot.eligible ? referenceViewBuildsOnApproval(facts, { view: slot.view, attemptId: null }) : [],
      lineageId: slot.row === null ? null : referenceViewLineageId(slot.row),
      downstreamBuilding: referenceViewDescendantBusy(slot.view, input.building),
      recoverable: projection.recoverable,
    };
  });
}

/**
 * The whole sheet for one character, as the studio and slice 3's consumers read
 * it: every `angles × wardrobes` slot, always, `missing` where no row exists.
 *
 * A character that is not this owner's reads as an empty set rather than an
 * error — the surface is additive, and a foreign id must not be distinguishable
 * from an unbuilt one.
 */
export async function getReferenceViewSet(
  characterId: string,
  ownerId: string,
  sink?: DiagnosticSink,
  executor?: ReferenceViewExecutor,
): Promise<ReferenceViewSetSummary> {
  // Ordinary reads repair crash-left pending rows first, and settle any current
  // view whose file is gone (the image sweep's transition, on read) so no build
  // is admitted from bytes that no longer exist. Callers already inside the
  // character lock pass their executor and observe the transaction's snapshot.
  if (executor === undefined) {
    await reconcileExpiredReferenceViewWork(characterId);
    await reconcileLostReferenceViewFiles(characterId);
  }
  const reader = executor ?? db();
  const accepted = await readAcceptedPortrait(characterId, ownerId, reader);
  if (accepted === undefined) return emptyReferenceViewSetSummary();
  const character = await readReferenceViewCharacter(characterId, ownerId, reader, sink);
  if (character === undefined) return emptyReferenceViewSetSummary();
  const eligibleSlots = new Set(character.plan.map(slotKey));

  const rows = await currentReferenceViewRows(characterId, reader);
  const statuses = await readViewImageStatuses(rows, reader);
  const offered = await readOfferedOutputs(rows, ownerId, reader);

  const bySlot = new Map<string, ReferenceViewRow>();
  for (const row of rows) {
    // A stored id the registry no longer knows describes a view nothing can
    // render, review or consume. It is dropped rather than surfaced: the slot it
    // used to fill reads `missing`, which is an action the owner can take.
    const angle = parseOrNull(referenceViewAngleIdSchema, row.angleId);
    const wardrobe = parseOrNull(referenceViewWardrobeSchema, row.wardrobe);
    if (angle === null || wardrobe === null) {
      sink?.push(
        diag("warn", REFERENCE_VIEW_UNKNOWN, "a stored reference view names an angle or wardrobe the registry dropped", {
          context: { characterId, viewId: row.id, angleId: row.angleId, wardrobe: row.wardrobe },
        }),
      );
      continue;
    }
    bySlot.set(slotKey({ angle, wardrobe }), row);
  }

  // Any leased slot keeps the set's background-status and polling surfaces
  // active; leased and pending slots together are what a replacement waits on.
  const live = await liveReferenceViewLeaseJobs(reader, characterId, new Date());
  const pendingSlots = [...bySlot.values()].flatMap((row): ReferenceView[] => {
    if (row.status !== "pending") return [];
    const angle = parseOrNull(referenceViewAngleIdSchema, row.angleId);
    const wardrobe = parseOrNull(referenceViewWardrobeSchema, row.wardrobe);
    return angle === null || wardrobe === null ? [] : [{ angle, wardrobe }];
  });
  return {
    acceptedImageId: accepted,
    building: live.length > 0,
    views: projectSheet({
      bySlot,
      statuses,
      offered,
      acceptedImageId: accepted,
      eligible: eligibleSlots,
      bodySetFor: character.bodySetFor,
      building: [...leasedSlots(live), ...pendingSlots],
    }),
  };
}

/**
 * Hold the character lock across eligibility projection and the selected asset
 * read. This is the consumer boundary: an apparent-age edit cannot commit
 * between approving a bare slot for use and opening its bytes.
 */
export async function withLockedReferenceViewSet<T>(
  characterId: string,
  ownerId: string,
  sink: DiagnosticSink | undefined,
  operation: (snapshot: {
    set: ReferenceViewSetSummary;
    /**
     * The ready view asset: its bytes, and the row's own `meta`.
     *
     * The meta rides along because a view's APPEARANCE REVISION lives there
     * (issue #551) and this is the read that already has the row open under the
     * lock; a caller that re-read it to ask what the view depicts could see a
     * different row than the one whose bytes it is about to send.
     */
    readReadyAsset: (imageId: string) => Promise<{ buffer: Buffer; meta: unknown } | null>;
  }) => Promise<T>,
): Promise<T> {
  return withReferenceViewLock(characterId, async (tx) => {
    const set = await getReferenceViewSet(characterId, ownerId, sink, tx);
    const readReadyAsset = async (imageId: string): Promise<{ buffer: Buffer; meta: unknown } | null> => {
      const [asset] = await tx.select().from(images).where(and(
        eq(images.id, imageId), eq(images.ownerId, ownerId), eq(images.kind, "reference_view"),
      )).limit(1);
      if (asset?.status !== "ready") return null;
      const buffer = await readImageBytes(asset);
      return buffer === null ? null : { buffer, meta: asset.meta };
    };
    return operation({ set, readReadyAsset });
  });
}

/** One slot's summary, read fresh — what every per-view write answers with. */
export async function getReferenceViewSummary(
  characterId: string,
  ownerId: string,
  view: ReferenceView,
  sink?: DiagnosticSink,
): Promise<ReferenceViewSummary> {
  const set = await getReferenceViewSet(characterId, ownerId, sink);
  return set.views.find((entry) => sameReferenceView(entry, view)) ?? unbuiltSummary(view, false);
}

/** One slot's summary read inside the caller's transaction, so a write answers with what it wrote. */
export async function slotSummaryInTransaction(
  tx: ReferenceViewTransaction,
  characterId: string,
  ownerId: string,
  view: ReferenceView,
  sink?: DiagnosticSink,
): Promise<ReferenceViewSummary> {
  const set = await getReferenceViewSet(characterId, ownerId, sink, tx);
  return set.views.find((entry) => sameReferenceView(entry, view)) ?? unbuiltSummary(view, true);
}

/**
 * The slots a "build what is missing" request should render: every planned view
 * whose projected state is `missing`, `failed` or `stale` and whose upstream is
 * approved (`referenceViewsReadyToBuild`) — on a fresh character, the root view
 * alone. The rest build as their upstream views are approved.
 *
 * Deliberately NOT `rejected` — the owner said no to that view, and a bulk build
 * must not quietly re-render something they turned down. A rejected slot is
 * rebuilt one at a time, through its own regenerate. Nor a `recoverable` failed
 * slot: its render was paid for, and recovery brings its image back for free.
 */
export function referenceViewsToRebuild(
  set: ReferenceViewSetSummary,
  planned: readonly ReferenceView[],
): readonly ReferenceView[] {
  const wanted = new Set(planned.map((view) => slotKey(view)));
  return referenceViewsReadyToBuild(set.views).filter((view) => wanted.has(slotKey(view)));
}
