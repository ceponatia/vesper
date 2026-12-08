"use client";

import { useState, type SetStateAction } from "react";
import {
  emptyBodyReferenceSet,
  referenceViewAncestors,
  referenceViewAngles,
  referenceViewsReadyToBuild,
  referenceViewsWaitingInBatch,
  referenceViewWardrobeEntries,
  sameReferenceView,
  type CharacterPortraitAcceptance,
} from "@/contracts";
import {
  referenceViewsApi,
  type ReferenceViewAngleId,
  type ReferenceViewSummary,
  type ReferenceViewWardrobe,
} from "@/lib/client/api";
import { useAsyncData } from "@/components/hooks/use-async";
import { usePollWhile } from "@/components/hooks/use-poll-while";
import {
  referenceViewBuildActionLabel,
  referenceViewBuildQueuedTitle,
  referenceViewDependentsCopy,
  referenceViewFailedTileHint,
  referenceViewRebuildQueuedTitle,
  referenceViewRecoverActionLabel,
  referenceViewRecoverFailedTitle,
  referenceViewRecoveredToast,
  referenceViewRefusalCopy,
  referenceViewSelectionActionLabel,
  referenceViewSelectionBlockedHint,
  referenceViewSelectionWaitingHint,
  referenceViewStateCopy,
  referenceViewUploadConfirmLabel,
  referenceViewWaitingCopy,
} from "./reference-view-copy";
import { ReferenceViewHistory, type ReferenceViewHistorySlot } from "./reference-view-history";
import { ActionMenu } from "@/components/ui/action-menu";
import { Button } from "@/components/ui/button";
import { EntityImage } from "@/components/ui/entity-image";
import { ReferenceViewFeedbackNote, ReferenceViewReviewer, referenceViewLabel } from "./reference-view-reviewer";
import {
  discardReferenceViewFeedbackDraft,
  writeReferenceViewFeedbackDraft,
  type ReferenceViewFeedbackDrafts,
} from "./reference-view-review-drafts";
import { Tag } from "@/components/ui/tag";
import { useToast } from "@/components/ui/toast";
import { PortraitCropUploadDialog } from "./avatar-upload-dialog";
import { BodyReferencesSection } from "./body-references-section";
import { settledReferenceViewSelectionKeys } from "./reference-view-selection";

/**
 * The portrait tab's reference view sheet: the accepted portrait seen from the
 * other three sides, dressed and undressed, each one reviewable and replaceable
 * on its own.
 *
 * The grid is the shape of the REGISTRY, not of the rows that happen to exist —
 * one row of tiles per wardrobe state, one tile per angle, after acceptance. A slot with
 * no row is a tile that says "not built" and offers to build it, which is
 * something the owner can act on; a hole in the grid is not.
 *
 * Loading and failed reads retain the current viewer and offer retry. A polling
 * failure must not discard an author's feedback or hide their review surface.
 *
 * A tile thumbnail opens the studio's shared photo collection. An explicit
 * Review action still opens the attempt-pinned reviewer, where silently
 * swapping a picture during approval would be unsafe.
 *
 * A tile's **History** opens that slot's retained attempts in their own
 * overlay (`reference-view-history.tsx`), mounted last and only while open.
 *
 * **Regeneration is a selection, not a queue the owner works through.** Every
 * attempted tile carries a checkbox, and the selection submits as ONE request
 * that the server admits, charges and runs as one batch. Nothing here waits for
 * one rebuild to finish before the next may be asked for: what a rebuild costs
 * is the image budget's question, and the studio must not invent a second,
 * quieter limit by making the owner click eight times.
 *
 * **The sheet builds in order.** A tile whose upstream view is not approved
 * (`waitingOn`) shows a waiting state instead of a build control; approving a
 * view, or uploading one, builds the views made from it, and both controls say
 * how many before they are used.
 *
 * **Body images are optional** (`body-references-section.tsx`): once a portrait
 * is accepted, the collapsed disclosure holds the up-to-two full-body inputs.
 * They are read with the set, so changing one and the views it made out of
 * date show up in the same refresh.
 */

const POLL_MS = 3000;

/** The empty selection, shared so clearing one twice is not two renders. */
const NO_SLOTS: ReadonlySet<string> = new Set<string>();

/** One tile's identity, spelled once. */
function slotKey(view: { angle: string; wardrobe: string }): string {
  return `${view.angle} ${view.wardrobe}`;
}

export interface ReferenceViewsPanelProps {
  characterId: string;
  /** The character's display name, for the body images' alt text. */
  name: string;
  /** Identity of the saved apparent-age value that determines eligibility. */
  planKey: string;
  views: ReturnType<typeof usePortraitReferenceViews>;
  onEnlarge: (imageId: string) => void;
  /**
   * Which portrait the character's identity comes from, and whether the one on
   * screen is it. Views are measured against the ACCEPTED portrait, so the read
   * is keyed on it: accepting a different one makes every existing view stale,
   * and a set read against the old pointer would keep claiming they are fine.
   */
  acceptance: CharacterPortraitAcceptance;
  /** Called after anything that may have changed the set — the parent refetches. */
  onChanged: () => void;
}

export function usePortraitReferenceViews(characterId: string, acceptedImageId: string | null, planKey: string) {
  const query = useAsyncData(async () => {
    const result = await referenceViewsApi.get(characterId);
    return result.ok ? { ok: true as const, data: { ...result.data, characterId } } : result;
  }, [characterId, acceptedImageId, planKey]);
  return { ...query, data: query.data?.characterId === characterId ? query.data : null };
}

export function ReferenceViewsPanel({ characterId, name, planKey, acceptance, views, onEnlarge, onChanged }: ReferenceViewsPanelProps) {
  const toast = useToast();
  const [busySlot, setBusySlot] = useState<string | null>(null);
  /**
   * Slots with a recovery request in flight — a Set of their own, not
   * `busySlot`: a recovery can take minutes when Civitai is slow, and
   * `busySlot` is a single sheet-wide value, so sharing it froze every other
   * tile's Regenerate, Upload and Recover, and the batch action, for as long
   * as one recovery ran. Several tiles may recover at once; only the
   * recovering tile itself, and a batch submission that includes it, waits.
   */
  const [recovering, setRecovering] = useState<ReadonlySet<string>>(NO_SLOTS);
  const [building, setBuilding] = useState(false);
  /** The slots the owner has ticked, waiting to be submitted together. */
  const [selection, setSelection] = useState<{ planKey: string; slots: ReadonlySet<string> }>(() => ({ planKey, slots: NO_SLOTS }));
  // React's previous-prop pattern clears the old plan during render without an
  // effect or a panel remount, so feedback and open review state stay intact.
  if (selection.planKey !== planKey) setSelection({ planKey, slots: NO_SLOTS });
  const selected = selection.planKey === planKey ? selection.slots : NO_SLOTS;
  const setSelected = (action: SetStateAction<ReadonlySet<string>>) => {
    setSelection((current) => {
      const previous = current.planKey === planKey ? current.slots : NO_SLOTS;
      const slots = typeof action === "function" ? action(previous) : action;
      return { planKey, slots };
    });
  };
  /**
   * The slots the server has accepted a rebuild for but whose rows have not
   * caught up yet. It replaces the old character-wide lock: a live batch marks
   * ITS OWN targets busy and leaves every other tile — and the checkboxes —
   * usable, so the next selection can be assembled while this one runs.
   */
  const [submitted, setSubmitted] = useState<ReadonlySet<string>>(NO_SLOTS);
  const [submitting, setSubmitting] = useState(false);
  const [enlarged, setEnlarged] = useState<ReferenceViewSummary | null>(null);
  const [historySlot, setHistorySlot] = useState<ReferenceViewHistorySlot | null>(null);
  // The viewer may close through Escape or its backdrop. Keep unfinished notes
  // at the panel session boundary so reopening the exact attempt restores them.
  const [reviewDrafts, setReviewDrafts] = useState<ReferenceViewFeedbackDrafts>({});
  const [uploadTarget, setUploadTarget] = useState<{
    angle: ReferenceViewAngleId;
    wardrobe: ReferenceViewWardrobe;
    label: string;
  } | null>(null);

  const set = views.data?.set ?? null;
  // A build is live server-side, or a slot is still holding a pending row. Both
  // arm the poll: the job row covers the stretch before the first row is
  // reserved, where the rows alone say nothing is happening.
  const inFlight =
    (set?.building ?? false) ||
    (set?.views.some((view) => view.state === "pending") ?? false) ||
    building ||
    // The optimistic marks a submit placed keep the poll alive until a tick has
    // pruned them, so a batch that settles before the first tick cannot leave a
    // tile busy forever.
    submitted.size > 0;

  usePollWhile(
    inFlight,
    () => {
      // The optimistic marks are dropped as the rows catch up: a slot the set
      // now reports `pending` has its own "building…" chip to carry it, and a
      // set with nothing live has settled everything it was going to.
      setSubmitted((prev) => {
        const current = views.data?.set;
        if (prev.size === 0 || !current) return prev;
        if (!current.building && !current.views.some((view) => view.state === "pending")) return NO_SLOTS;
        const next = new Set(prev);
        for (const view of current.views) {
          if (view.state === "pending") next.delete(slotKey(view));
        }
        return next.size === prev.size ? prev : next;
      });
      views.reload({ silent: true });
      onChanged();
    },
    POLL_MS,
  );

  if (set === null) return (
    <div className="space-y-2 text-sm text-paper-400" role="status">
      <p>{views.error ? "Reference views could not be loaded." : "Loading reference views…"}</p>
      {views.error ? <Button size="sm" onClick={() => views.reload()}>Retry reference views</Button> : null}
    </div>
  );

  // Before the first portrait is chosen, there is nothing to review or configure.
  // Keep existing attempts and live builds visible even if acceptance is cleared.
  if (!acceptance.acceptedImageId && !inFlight && set.views.every((view) => view.state === "missing" || view.state === "ineligible")) return null;

  const bySlot = new Map(set.views.map((view) => [slotKey(view), view]));
  // The server's own rule: wanted, and not waiting on an unapproved upstream.
  const buildableViews = referenceViewsReadyToBuild(set.views);
  // Read back off the set rather than out of the checkbox state, so a slot that
  // vanished between tick and submit cannot inflate the count the owner is shown.
  const selectedViews = set.views.filter(
    (view) =>
      view.state !== "ineligible" &&
      view.state !== "pending" &&
      // A slot that started waiting after it was ticked has nothing approved to
      // be rebuilt from; the server would refuse the whole selection for it.
      view.waitingOn === null &&
      // A view whose dependents are still rendering may not be replaced yet;
      // the server would refuse the whole selection as busy.
      !view.downstreamBuilding &&
      view.attemptId !== null &&
      !submitted.has(slotKey(view)) &&
      selected.has(slotKey(view)),
  );
  // The server's batch rule (`referenceViewsWaitingInBatch`): a ticked view built
  // from another ticked view would render from the attempt this same request
  // replaces, so it is left out — counted nowhere, charged nowhere — and its new
  // upstream's approval builds it.
  const waitingInSelection = referenceViewsWaitingInBatch(selectedViews);
  const regenerableViews = selectedViews.filter(
    (view) => !waitingInSelection.some((entry) => sameReferenceView(entry, view)),
  );
  /** Whether a view this one is built from is ticked — its checkbox waits on that. */
  const ancestorSelected = (view: { angle: ReferenceViewAngleId; wardrobe: ReferenceViewWardrobe }): boolean =>
    referenceViewAncestors(view).some((ancestor) => selectedViews.some((entry) => sameReferenceView(entry, ancestor)));

  // What an upload into the open dialog's slot would build — read off the live
  // set, so a poll that changes the dependents changes the disclosed count.
  const uploadBuilds = uploadTarget === null ? 0 : (bySlot.get(slotKey(uploadTarget))?.uploadBuilds.length ?? 0);

  const refetch = () => {
    views.reload({ silent: true });
    onChanged();
  };

  const reportQueue = (
    outcome: {
      queued: boolean;
      reason: "budget" | "storage" | "busy" | null;
      planned: number;
      admitted: number;
      targets: readonly { state: "queued" | "busy" | "budget" | "storage" }[];
    },
    queuedTitle: string,
  ) => {
    if (outcome.queued) {
      const busy = outcome.targets.filter((target) => target.state === "busy").length;
      toast.push({
        title: queuedTitle,
        ...(busy > 0
          ? { description: `${String(busy)} selected ${busy === 1 ? "slot is" : "slots are"} already building.` }
          : {}),
      });
      return;
    }
    const reason = outcome.reason;
    toast.push({
      title: "The views were not built",
      description: reason === null ? "Everything is already up to date." : referenceViewRefusalCopy[reason],
      ...(reason === null ? {} : { tone: "error" as const }),
    });
  };

  const buildAll = async () => {
    setBuilding(true);
    const result = await referenceViewsApi.build(characterId);
    setBuilding(false);
    if (!result.ok) {
      toast.push({ title: "Could not build the views", description: result.error.message, tone: "error" });
      return;
    }
    reportQueue(result.data.views, referenceViewBuildQueuedTitle(result.data.views.admitted));
    refetch();
  };

  const unmark = (keys: readonly string[]) => {
    setSubmitted((prev) => {
      const next = new Set(prev);
      for (const key of keys) next.delete(key);
      return next;
    });
  };

  /**
   * Rebuild every named slot in ONE request — the single card's Regenerate is
   * this call with one target, so both paths are charged, admitted and run the
   * same way.
   *
   * A budget or storage refusal preserves the selection. Queued targets and
   * targets the server reports as already busy both leave the selection because
   * they need no second submission.
   */
  const regenerate = async (targets: readonly ReferenceViewSummary[]) => {
    if (targets.length === 0) return;
    const keys = targets.map(slotKey);
    setSubmitting(true);
    setSubmitted((prev) => new Set([...prev, ...keys]));
    const result = await referenceViewsApi.regenerate(
      characterId,
      targets.map((view) => ({ angle: view.angle, wardrobe: view.wardrobe })),
    );
    setSubmitting(false);
    if (!result.ok) {
      unmark(keys);
      toast.push({
        title: keys.length === 1 ? "Could not rebuild that view" : "Could not rebuild those views",
        description: result.error.message,
        tone: "error",
      });
      return;
    }
    const queued = new Set(
      result.data.views.targets
        .filter((target) => target.state === "queued")
        .map(slotKey),
    );
    const accepted = settledReferenceViewSelectionKeys(result.data.views.targets);
    unmark(keys.filter((key) => !queued.has(key)));
    if (accepted.size > 0) {
      setSelected((current) => {
        const next = new Set(current);
        for (const key of accepted) next.delete(key);
        return next;
      });
    }
    reportQueue(result.data.views, referenceViewRebuildQueuedTitle(result.data.views.admitted));
    refetch();
  };

  const pickUpload = (view: ReferenceViewSummary) => {
    const slot = slotKey(view);
    if (view.state === "pending" || view.downstreamBuilding || submitted.has(slot) || submitting || busySlot !== null) return;
    const angle = referenceViewAngles.find((entry) => entry.id === view.angle)?.label ?? view.angle;
    const wardrobe = referenceViewWardrobeEntries.find((entry) => entry.id === view.wardrobe)?.label ?? view.wardrobe;
    setUploadTarget({ angle: view.angle, wardrobe: view.wardrobe, label: `${angle}, ${wardrobe}` });
  };

  const uploadReference = async (dataUrl: string): Promise<{ ok: true } | { ok: false; message: string }> => {
    const target = uploadTarget;
    if (!target) return { ok: false, message: "Choose a reference-view slot again." };
    const current = set?.views.find((view) => slotKey(view) === slotKey(target));
    if (current?.state === "pending" || current?.downstreamBuilding === true || submitted.has(slotKey(target)) || submitting) {
      refetch();
      return { ok: false, message: "That slot, or a view built from it, is building. Wait for it to finish, then confirm this image again." };
    }
    const slot = slotKey(target);
    setBusySlot(slot);
    const result = await referenceViewsApi.upload(characterId, target.angle, target.wardrobe, dataUrl);
    setBusySlot(null);
    if (!result.ok) {
      refetch();
      return { ok: false, message: result.error.message };
    }
    const dependents = referenceViewDependentsCopy(result.data.dependents);
    toast.push({
      title: "View replaced",
      description: dependents ?? "Your own image is now this angle's reference.",
      ...(result.data.dependents.reason === null ? {} : { tone: "error" as const }),
    });
    refetch();
    return { ok: true };
  };

  /**
   * Recover a failed attempt's already-paid-for render. No charge, so unlike
   * upload or regenerate this never needs to ask whether the slot can afford
   * to start one; the server still admits it as image work, against the
   * owner's job cap (429) and image-lane backpressure (503). Tracked in
   * `recovering`, not `busySlot`: Civitai can take minutes to answer, and only
   * this slot (and a batch submission that includes it) should wait on it.
   * Every refusal shows the server's own message, and the refetch reads the
   * offer afresh: one that is gone (Civitai lost the bytes, or the render no
   * longer matches what it would be built from) drops the tile's recover
   * action, and one that stands — a transient failure, a full job cap, a
   * shed — keeps it for another try.
   */
  const recoverView = async (view: ReferenceViewSummary) => {
    if (view.attemptId === null) return;
    const slot = slotKey(view);
    setRecovering((prev) => new Set(prev).add(slot));
    const result = await referenceViewsApi.recover(characterId, view.angle, view.wardrobe, view.attemptId);
    setRecovering((prev) => {
      const next = new Set(prev);
      next.delete(slot);
      return next;
    });
    if (!result.ok) {
      toast.push({ title: referenceViewRecoverFailedTitle, description: result.error.message, tone: "error" });
      refetch();
      return;
    }
    toast.push(referenceViewRecoveredToast);
    refetch();
  };

  return (
    <div className="flex flex-col gap-5">
      {views.error ? <div role="status" className="flex flex-wrap items-center gap-2 text-sm text-paper-400"><span>Reference views could not be refreshed.</span><Button size="sm" onClick={() => views.reload({ silent: true })}>Retry</Button></div> : null}
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="flex min-w-0 max-w-2xl flex-col gap-2">
          <h3 className="text-base font-medium text-paper-100">Reference views</h3>
          <p className="text-sm text-paper-400">
            Check each angle against the accepted portrait, then approve the views that look right. Only approved views
            are used in new images.
          </p>
          {inFlight || submitting ? <p className="text-xs text-paper-400">Slots that are not building remain available.</p> : null}
        </div>
        {buildableViews.length > 0 && acceptance.acceptedImageId ? (
          <Button size="sm" variant="primary" className="ml-auto" busy={building} onClick={buildAll}>
            {referenceViewBuildActionLabel(buildableViews.length)}
          </Button>
        ) : null}
      </div>

      {acceptance.acceptedImageId ? (
        <BodyReferencesSection
          characterId={characterId}
          name={name}
          body={views.data?.bodyReferences ?? emptyBodyReferenceSet()}
          // A body image changed mid-build strands that build's renders, so the
          // server refuses it; the controls wait with the sheet.
          building={inFlight || submitting}
          onEnlarge={onEnlarge}
          onChanged={refetch}
        />
      ) : null}

      {selectedViews.length > 0 ? (
        <div className="flex flex-wrap items-center gap-2 rounded-card border border-ink-600 bg-ink-950/40 p-2">
          {regenerableViews.length > 0 ? (
            <Button
              size="sm"
              variant="primary"
              busy={submitting}
              disabled={busySlot !== null || selectedViews.some((view) => recovering.has(slotKey(view)))}
              onClick={() => void regenerate(regenerableViews)}
            >
              {referenceViewSelectionActionLabel(regenerableViews.length)}
            </Button>
          ) : null}
          <Button size="sm" variant="quiet" onClick={() => setSelected(NO_SLOTS)}>
            Clear selection
          </Button>
          {waitingInSelection.length > 0 ? (
            <p className="w-full text-xs text-paper-400">{referenceViewSelectionWaitingHint(waitingInSelection.length)}</p>
          ) : null}
        </div>
      ) : null}

      {referenceViewWardrobeEntries.map((wardrobe) => (
        <div key={wardrobe.id} className="flex flex-col gap-3">
          <h4 className="text-sm font-medium text-paper-200">{wardrobe.label}</h4>
          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 xl:grid-cols-4">
            {referenceViewAngles.map((angle) => {
              const view = bySlot.get(slotKey({ angle: angle.id, wardrobe: wardrobe.id }));
              if (!view) return null;
              const slot = slotKey(view);
              const busy = busySlot === slot;
              const label = `${angle.label}, ${wardrobe.label}`;
              // A slot is selectable once something has been attempted in it —
              // there is nothing to REbuild in an empty or still-rendering one.
              const attempted = view.attemptId !== null;
              const eligible = view.state !== "ineligible";
              const slotBuilding = view.state === "pending" || submitted.has(slot);
              // Nothing may build this slot until the view it is built from is
              // approved, so it shows that instead of a build control. An empty
              // slot reads "waiting"; one with an image keeps its own state chip.
              const waitingFor = eligible && !slotBuilding && view.waitingOn !== null ? referenceViewLabel(view.waitingOn) : null;
              const copy =
                waitingFor !== null && view.state === "missing"
                  ? { label: referenceViewWaitingCopy.label, tone: referenceViewWaitingCopy.tone, hint: referenceViewWaitingCopy.hint(waitingFor) }
                  : referenceViewStateCopy[view.state];
              const rebuildable = attempted && eligible && view.waitingOn === null;
              // Views built from this one are still rendering: replacing it now
              // (regenerate or upload) would strand them, so it waits like a
              // building slot does, with the same hint.
              const replacementBlocked = slotBuilding || view.downstreamBuilding;
              return (
                <div
                  key={angle.id}
                  className="flex min-w-0 flex-col gap-3 rounded-card border border-ink-600 bg-ink-800 p-3"
                >
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    {rebuildable && !replacementBlocked ? (
                      <label
                        className="touch-target flex cursor-pointer items-center gap-2 text-sm font-medium text-paper-100"
                        title={ancestorSelected(view) ? referenceViewSelectionBlockedHint : undefined}
                      >
                        <input
                          type="checkbox"
                          className="accent-accent-500"
                          // Unticked and disabled while a view it is built from is
                          // ticked: one request may not rebuild both.
                          checked={selected.has(slot) && !ancestorSelected(view)}
                          disabled={ancestorSelected(view) || recovering.has(slot)}
                          aria-label={`Select ${label} for regeneration`}
                          onChange={() =>
                            setSelected((prev) => {
                              const next = new Set(prev);
                              if (!next.delete(slot)) next.add(slot);
                              return next;
                            })
                          }
                        />
                        {angle.label}
                      </label>
                    ) : (
                      <span className="text-sm font-medium text-paper-100">{angle.label}</span>
                    )}
                    <Tag tone={copy.tone} title={copy.hint}>
                      {copy.label}
                    </Tag>
                  </div>
                  <div className="flex aspect-[3/4] items-center justify-center overflow-hidden rounded-card border border-ink-700 bg-ink-900">
                    {view.imageId ? (
                      <button
                        type="button"
                        onClick={() => { if (view.imageId !== null) onEnlarge(view.imageId); }}
                        aria-label={`Enlarge ${label}`}
                        className="block h-full w-full cursor-pointer"
                      >
                        <EntityImage imageId={view.imageId} name={angle.label} alt={label} className="h-full w-full" />
                      </button>
                    ) : (
                      <span className="px-2 text-center text-xs text-paper-500">{copy.label}</span>
                    )}
                  </div>
                  {waitingFor !== null ? (
                    <p className="text-xs leading-relaxed text-paper-400">{referenceViewWaitingCopy.hint(waitingFor)}</p>
                  ) : view.state === "failed" || view.state === "rejected" || view.state === "stale" || view.state === "ineligible" ? (
                    <p className="text-xs leading-relaxed text-paper-400">{referenceViewFailedTileHint(view)}</p>
                  ) : null}
                  <ReferenceViewFeedbackNote feedback={view.feedback} />
                  <div className="mt-auto flex flex-wrap items-center gap-2">
                    {view.state === "unreviewed" ? (
                      <>
                        <Button size="sm" variant="primary" onClick={() => setEnlarged(view)}>
                          Review image
                        </Button>
                      </>
                    ) : null}
                    {view.state === "failed" && view.recoverable ? (
                      <Button
                        size="sm"
                        variant="primary"
                        busy={recovering.has(slot)}
                        disabled={replacementBlocked || submitting || busySlot !== null}
                        title={replacementBlocked ? referenceViewRefusalCopy.busy : undefined}
                        onClick={() => void recoverView(view)}
                      >
                        {referenceViewRecoverActionLabel}
                      </Button>
                    ) : null}
                    {rebuildable ? (
                      <Button
                        size="sm"
                        variant="ghost"
                        busy={slotBuilding}
                        disabled={replacementBlocked || busySlot !== null || recovering.has(slot)}
                        title={replacementBlocked ? referenceViewRefusalCopy.busy : undefined}
                        onClick={() => void regenerate([view])}
                      >
                        Regenerate
                      </Button>
                    ) : null}
                    <ActionMenu
                      label="More"
                      ariaLabel={`${label} actions`}
                      items={[
                        ...(view.state === "approved" || view.state === "rejected" ? [
                          { label: "Review details", onSelect: () => setEnlarged(view) },
                        ] : []),
                        { label: "Upload image", onSelect: () => pickUpload(view), busy, disabled: !eligible || replacementBlocked || submitting || busySlot !== null || recovering.has(slot) },
                        ...(attempted ? [{
                          label: "History",
                          // Read-only: a busy upload or review must not disable history.
                          onSelect: () => setHistorySlot({ angle: view.angle, wardrobe: view.wardrobe, label }),
                        }] : []),
                      ]}
                    />
                  </div>
                </div>
              );
            })}
          </div>
        </div>
      ))}

      {uploadTarget ? <PortraitCropUploadDialog
        open
        onClose={() => setUploadTarget(null)}
        name={uploadTarget.label}
        title={`Upload ${uploadTarget.label} view`}
        description={uploadBuilds > 0
          ? "Crop or fit the image in the 3:4 frame, then confirm the exact preview that will replace this reference view. An upload counts as approved, so it also builds the views made from it."
          : "Crop or fit the image in the 3:4 frame, then confirm the exact preview that will replace this reference view."}
        confirmLabel={referenceViewUploadConfirmLabel(uploadBuilds)}
        onUpload={uploadReference}
      /> : null}

      {enlarged ? <ReferenceViewReviewer characterId={characterId} initialView={enlarged} set={set}
        drafts={reviewDrafts}
        onDraftChange={(attemptId, feedback) => setReviewDrafts((current) => writeReferenceViewFeedbackDraft(current, attemptId, feedback))}
        onDraftDiscard={(attemptId) => setReviewDrafts((current) => discardReferenceViewFeedbackDraft(current, attemptId))}
        onClose={() => setEnlarged(null)} onChanged={refetch} /> : null}

      {/* Mounted only while open, so the read happens on the click rather than on
          every render of the sheet, and last in the tree so its overlay sits above
          the panel's own viewer. */}
      {historySlot === null ? null : (
        <ReferenceViewHistory characterId={characterId} slot={historySlot} onClose={() => setHistorySlot(null)}
          onRestored={(view) => { setHistorySlot(null); setEnlarged(view); refetch(); }} />
      )}
    </div>
  );
}
