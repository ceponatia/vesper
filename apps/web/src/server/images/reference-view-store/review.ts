import fs from "node:fs/promises";
import path from "node:path";
import { and, eq } from "drizzle-orm";
import type { DiagnosticSink } from "@/contracts/diagnostics";
import {
  REFERENCE_VIEW_GENERATION_VERSION,
  referenceViewBodySetMoved,
  referenceViewDescendantBusy,
  type ReferenceView,
  type ReferenceViewSummary,
  type ReferenceViewReviewRequest,
} from "@/contracts";
import { characterReferenceViews, db, images } from "../../db";
import { createImageAsset, readImageBytes } from "../asset-storage";
import { deleteOwnedImage } from "../asset-deletion";
import { absoluteImagePath, containedAbsoluteImagePath } from "../paths";
import { log } from "@/server/log";
import { withReferenceViewLock } from "./lock";
import { buildingReferenceViewSlots, referenceViewReplacementBusy } from "./leases";
import {
  planIncludes,
  approvedUpstreamLineageId,
  readAcceptedPortrait,
  readReferenceViewCharacter,
  readAcceptedPortraitSource,
  currentReferenceViewRow,
  getReferenceViewSet,
  slotSummaryInTransaction,
} from "./sheet";
import { restoreUnavailable } from "./history";

// Apply owner verdicts and restore retained bytes without rewriting prior attempts.

export type ReferenceViewReviewVerdict = ReferenceViewReviewRequest["verdict"];

export type ReferenceViewWriteRefusal = "not_found" | "not_ready" | "changed" | "incompatible" | "ineligible" | "busy" | "expired" | "unavailable";

export type ReviewReferenceViewResult =
  | { status: "reviewed"; view: ReferenceViewSummary }
  | { status: ReferenceViewWriteRefusal };

/** Review exactly the attempt and revision displayed; Undo only clears that last verdict. */
export async function reviewReferenceView(input: ReferenceViewReviewRequest & {
  characterId: string;
  ownerId: string;
  view: ReferenceView;
  sink?: DiagnosticSink;
}): Promise<ReviewReferenceViewResult> {
  return withReferenceViewLock<ReviewReferenceViewResult>(input.characterId, async (tx) => {
    const character = await readReferenceViewCharacter(input.characterId, input.ownerId, tx, input.sink);
    if (character === undefined) return { status: "not_found" };
    if (!planIncludes(character.plan, input.view)) return { status: "ineligible" };
    const accepted = await readAcceptedPortrait(input.characterId, input.ownerId, tx);
    if (accepted === undefined) return { status: "not_found" };
    const row = await currentReferenceViewRow(input.characterId, input.view, tx);
    if (!row || row.id !== input.attemptId || row.reviewRevision !== input.expectedRevision) return { status: "changed" };
    const undo = input.verdict === "undo";
    if (undo ? row.reviewedAt === null || !["ready", "rejected"].includes(row.status)
      : row.status !== "ready" || row.reviewedAt !== null) return { status: "not_ready" };
    // Undoing an APPROVAL while views built from this one are rendering would
    // leave those paid renders stale on arrival — finalization does not
    // revalidate the upstream — so it waits, like any replacement of the view.
    // An approval, a rejection, and an undo of a rejection change nothing a
    // dependent was built from, so they never wait on this.
    if (undo && row.status === "ready" &&
        referenceViewDescendantBusy(input.view, await buildingReferenceViewSlots(tx, input.characterId, input.ownerId))) {
      return { status: "busy" };
    }
    const source = await readAcceptedPortraitSource(input.characterId, input.ownerId, tx);
    if (!source.ok || row.sourceImageId !== source.imageId || row.sourceContentHash !== source.contentHash ||
        row.generationVersion !== REFERENCE_VIEW_GENERATION_VERSION) return { status: "incompatible" };
    // A rendered view from a body-image set the owner has since changed is
    // stale like one from a replaced portrait, and approving it would build its
    // dependents from a body the owner has moved away from.
    if (referenceViewBodySetMoved({
      method: row.method, bodyReferenceSet: row.bodyReferenceSet, currentBodyReferenceSet: character.bodySetFor(input.view),
    })) return { status: "incompatible" };
    // A view rendered from an upstream view that is no longer that slot's
    // approved current attempt is stale exactly as one from a replaced portrait
    // is — and approving it would build its own dependents from a stale body.
    if (row.upstreamViewId !== null) {
      const set = await getReferenceViewSet(input.characterId, input.ownerId, input.sink, tx);
      if (approvedUpstreamLineageId(set, input.view) !== row.upstreamViewId) return { status: "incompatible" };
    }
    const [asset] = await tx.select().from(images).where(and(eq(images.id, row.imageId ?? ""), eq(images.ownerId, input.ownerId))).limit(1);
    if (!asset || asset.status !== "ready" || await readImageBytes(asset) === null) return { status: "unavailable" };
    const [updated] = await tx.update(characterReferenceViews).set({
      status: input.verdict === "reject" ? "rejected" : "ready",
      verdict: undo ? null : input.verdict === "reject" ? "rejected" : "approved",
      reviewedByUserId: undo ? null : input.ownerId,
      reviewedAt: undo ? null : new Date(),
      reviewRevision: row.reviewRevision + 1,
      ...(input.verdict === "reject" ? { feedback: input.feedback ?? null } : {}),
    }).where(and(eq(characterReferenceViews.id, row.id), eq(characterReferenceViews.current, true),
      eq(characterReferenceViews.reviewRevision, input.expectedRevision))).returning({ id: characterReferenceViews.id });
    if (!updated) return { status: "changed" };
    return { status: "reviewed", view: await slotSummaryInTransaction(tx, input.characterId, input.ownerId, input.view, input.sink) };
  });
}

export type RestoreReferenceViewResult =
  | { status: "restored"; view: ReferenceViewSummary }
  | { status: ReferenceViewWriteRefusal };

/** A fresh candidate owns its own bytes. The original attempt and its verdict remain history. */
export async function restoreReferenceView(input: {
  characterId: string;
  ownerId: string;
  view: ReferenceView;
  attemptId: string;
  expectedCurrentAttemptId: string | null;
  expectedCurrentRevision: number;
}): Promise<RestoreReferenceViewResult> {
  const accepted = await readAcceptedPortrait(input.characterId, input.ownerId);
  if (accepted === undefined) return { status: "not_found" };
  const initial = await readReferenceViewCharacter(input.characterId, input.ownerId, db());
  if (initial === undefined) return { status: "not_found" };
  if (!planIncludes(initial.plan, input.view)) return { status: "ineligible" };
  const [attempt] = await db().select().from(characterReferenceViews).where(and(
    eq(characterReferenceViews.id, input.attemptId), eq(characterReferenceViews.characterId, input.characterId),
    eq(characterReferenceViews.angleId, input.view.angle), eq(characterReferenceViews.wardrobe, input.view.wardrobe),
  )).limit(1);
  if (!attempt) return { status: "not_found" };
  const source = await readAcceptedPortraitSource(input.characterId, input.ownerId);
  const unavailable = restoreUnavailable(
    attempt,
    source,
    await referenceViewReplacementBusy(input.characterId, input.ownerId, input.view),
    true,
    approvedUpstreamLineageId(await getReferenceViewSet(input.characterId, input.ownerId), input.view),
    initial.bodySetFor(input.view),
  );
  if (unavailable) return { status: unavailable === "current" ? "changed" : unavailable };
  const [asset] = await db().select().from(images).where(and(eq(images.id, attempt.imageId ?? ""),
    eq(images.ownerId, input.ownerId), eq(images.kind, "reference_view"))).limit(1);
  const bytes = asset?.status === "ready" ? await readImageBytes(asset) : null;
  if (!asset || !bytes) return { status: "unavailable" };

  const copy = await createImageAsset({ ownerId: input.ownerId, kind: "reference_view", entityKind: "character",
    entityId: input.characterId, prompt: asset.prompt,
    meta: { restoredFromAttemptId: attempt.id, restoredFromImageId: asset.id } });
  let installed = false;
  try {
    const destination = absoluteImagePath(copy);
    await fs.mkdir(path.dirname(destination), { recursive: true });
    await fs.writeFile(containedAbsoluteImagePath(destination), bytes, { flag: "wx", mode: 0o600 });
    const result = await withReferenceViewLock<RestoreReferenceViewResult>(input.characterId, async (tx) => {
      // Recheck ownership and accepted bytes after copying: no stale read authorizes a write.
      const latestSource = await readAcceptedPortraitSource(input.characterId, input.ownerId, tx);
      if (!latestSource.ok) return { status: latestSource.reason === "not_found" ? "not_found" : "incompatible" };
      const latestCharacter = await readReferenceViewCharacter(input.characterId, input.ownerId, tx);
      if (latestCharacter === undefined) return { status: "not_found" };
      if (!planIncludes(latestCharacter.plan, input.view)) return { status: "ineligible" };
      const current = await currentReferenceViewRow(input.characterId, input.view, tx);
      if ((current?.id ?? null) !== input.expectedCurrentAttemptId || (current?.reviewRevision ?? 0) !== input.expectedCurrentRevision) {
        return { status: "changed" };
      }
      const [latest] = await tx.select().from(characterReferenceViews).where(eq(characterReferenceViews.id, attempt.id)).limit(1);
      if (!latest) return { status: "unavailable" };
      const busy = current?.status === "pending" ||
        await referenceViewReplacementBusy(input.characterId, input.ownerId, input.view, tx);
      const approvedUpstream = approvedUpstreamLineageId(
        await getReferenceViewSet(input.characterId, input.ownerId, undefined, tx),
        input.view,
      );
      const refusal = restoreUnavailable(latest, latestSource, busy, true, approvedUpstream, latestCharacter.bodySetFor(input.view));
      if (refusal) return { status: refusal === "current" ? "changed" : refusal };
      const [liveAsset] = await tx.select({ status: images.status }).from(images).where(eq(images.id, asset.id)).limit(1);
      if (liveAsset?.status !== "ready" || latest.imageId !== asset.id) return { status: "unavailable" };
      // The retained image can expire immediately after this check; the candidate's independent bytes survive it.
      await tx.update(images).set({ status: "ready", bytes: bytes.length }).where(eq(images.id, copy.id));
      if (current) await tx.update(characterReferenceViews).set({ current: false, status: "superseded" }).where(eq(characterReferenceViews.id, current.id));
      // The copy shows exactly what the original shows, so it was rendered from
      // the same upstream attempt and the same body-image set — which the check
      // above has just confirmed are still that slot's approved upstream and the
      // character's set.
      const [candidate] = await tx.insert(characterReferenceViews).values({
        characterId: input.characterId, angleId: input.view.angle, wardrobe: input.view.wardrobe,
        current: true, status: "ready", sourceImageId: latestSource.imageId,
        sourceContentHash: latestSource.contentHash, generationVersion: latest.generationVersion,
        imageId: copy.id, method: latest.method, upstreamViewId: latest.upstreamViewId,
        bodyReferenceSet: latest.bodyReferenceSet,
        // The copy carries the original's lineage, so the views built from that
        // original read current again once the copy is approved.
        originAttemptId: latest.originAttemptId ?? latest.id,
      }).returning({ id: characterReferenceViews.id });
      if (!candidate) throw new Error("reference restoration returned no candidate");
      return { status: "restored", view: await slotSummaryInTransaction(tx, input.characterId, input.ownerId, input.view) };
    });
    installed = result.status === "restored";
    return result;
  } catch (error) {
    log.warn("images", "reference restoration failed", { characterId: input.characterId, attemptId: input.attemptId, error: String(error).slice(0, 300) });
    return { status: "unavailable" };
  } finally {
    // Only this operation's unused copy is compensated. No retained attempt is deleted.
    if (!installed) {
      try { await deleteOwnedImage(copy.id, input.ownerId, { kind: "reference_view" }); }
      catch (error) { log.warn("images", "unused reference copy cleanup failed", { imageId: copy.id, error: String(error).slice(0, 300) }); }
    }
  }
}
