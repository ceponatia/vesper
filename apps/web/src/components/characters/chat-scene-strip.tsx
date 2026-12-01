"use client";

import { useEffect, useId, useRef, useState } from "react";
import type { ReferenceViewWardrobe } from "@/contracts/images/reference-views";
import type { ScenePoseChoices } from "@/contracts/images/scene-pose";
import { chatsApi, galleryApi, imageProfilesApi, ownedImagesApi, type ImageRecord } from "@/lib/client/api";
import { useAsyncData } from "@/components/hooks/use-async";
import {
  imageRecoverableHint,
  imageRecoverActionLabel,
  imageRecoverFailedTitle,
  imageRecoveredToastTitle,
} from "@/components/images/recovery-copy";
import { selfieLabels, selfieSenderName } from "@/components/chat/scene-moment-attribution";
import { ImageProfileSelect } from "./image-profile-select";
import { ScenePosePicker, type SelectedScenePose } from "./scene-pose-picker";
import { Button } from "@/components/ui/button";
import { ConfirmDialog } from "@/components/ui/confirm-dialog";
import { EntityImage } from "@/components/ui/entity-image";
import { ImageLightbox } from "@/components/ui/image-lightbox";
import { Skeleton } from "@/components/ui/skeleton";
import { Tag } from "@/components/ui/tag";
import { useToast } from "@/components/ui/toast";

function sceneError(image: ImageRecord): string | null {
  const error = image.meta?.error?.trim();
  return error ? error : null;
}

/**
 * Manual scene-image renderer + history strip for a conversation. Generate is
 * disabled until the first exchange — the scene is composed from the transcript.
 * The scene list is OWNED by the conversation page (one fetch/poll shared with
 * the inline transcript moments); this strip renders it and queues.
 * The "Scene images" heading lives on the page's disclosure toggle, so the
 * strip's own header row is just the Generate action.
 */
export function SceneStrip({
  chatId,
  name,
  hasChat,
  scenes: sceneList,
  rendering,
  onRefresh,
  sceneModel,
  onSceneModelChange,
  sending,
}: {
  chatId: string;
  name: string;
  hasChat: boolean;
  /** The conversation's scene list (newest first), owned by the page. */
  scenes: ImageRecord[];
  /** A render job is live server-side (covers the composer step before the row exists). */
  rendering: boolean;
  /** Silent refetch of the shared list (after queueing). */
  onRefresh: () => void;
  /** The chat's stored scene pick — a profile id, or a legacy model id. */
  sceneModel: string;
  /** Save-on-select (no save button) — the page persists via the state PATCH. */
  onSceneModelChange: (profileId: string) => Promise<void>;
  /**
   * True while a reply is streaming. The model save goes through the chat-state
   * PATCH, which 409s for the whole exchange (`chatBusyResponse`), so the
   * control is disabled rather than left clickable and guaranteed to fail —
   * the bug behind the owner's 2026-08-05 report of a false "still in progress"
   * error.
   */
  sending: boolean;
}) {
  const toast = useToast();
  const sceneProfiles = useAsyncData(() => imageProfilesApi.list("scene"), []);
  const [generating, setGenerating] = useState(false);
  const [savingSceneModel, setSavingSceneModel] = useState(false);
  const [pickingPose, setPickingPose] = useState(false);
  const [selectedPose, setSelectedPose] = useState<SelectedScenePose | null>(null);
  const [poseWardrobe, setPoseWardrobe] = useState<ReferenceViewWardrobe>("clothed");
  const wardrobeGroup = useId();
  const needsPoseChoices = (pickingPose || selectedPose !== null) && !savingSceneModel && !sending;
  const poseChoices = useAsyncData<ScenePoseChoices | null>(
    () => needsPoseChoices ? chatsApi.scenePoseChoices(chatId) : Promise.resolve({ ok: true, data: null }),
    [chatId, needsPoseChoices, pickingPose, sceneModel],
  );
  const currentChoices = needsPoseChoices && !poseChoices.loading && !poseChoices.error ? poseChoices.data : null;
  const poseProblem = selectedPose === null ? undefined
    : currentChoices?.profileProblem ?? currentChoices?.fronts[poseWardrobe] ?? poseChoices.error?.message;
  const poseBlocked = selectedPose !== null && (currentChoices === null || Boolean(poseProblem));

  const changeSceneModel = async (profileId: string) => {
    setSavingSceneModel(true);
    try {
      await onSceneModelChange(profileId);
    } finally {
      setSavingSceneModel(false);
    }
  };
  const [enlarged, setEnlarged] = useState<{
    id: string;
    prompt: string | null;
    meta: ImageRecord["meta"];
    alt: string;
  } | null>(null);
  const [pendingDelete, setPendingDelete] = useState<string | null>(null);
  const [deleting, setDeleting] = useState(false);
  // Per-tile, not a single flag: Civitai's download retry can take minutes,
  // and only the recovering tile's own controls should wait on it.
  const [recovering, setRecovering] = useState<ReadonlySet<string>>(new Set());
  const baselineRef = useRef(0);

  const hasPendingRow = sceneList.some((s) => s.status === "pending");
  // Show a placeholder from the instant "Generate" is clicked (`generating`, local)
  // through the whole server-side job (`rendering` — the page polls while it's live):
  // the image row doesn't exist until the (slow) composer step finishes, so without
  // this the strip would give no feedback during compose — and an auto-queued or
  // mid-compose-refreshed render would show nothing at all. Once the pending row
  // lands, its own labeled tile takes over.
  const showComposing = (generating || rendering) && !hasPendingRow;

  // Release the button spinner once the server acknowledges the job (`rendering`)
  // or the queued row materialises; the shared tile then tracks progress.
  useEffect(() => {
    if (generating && (rendering || sceneList.length > baselineRef.current)) setGenerating(false);
  }, [sceneList.length, generating, rendering]);

  const generate = async () => {
    baselineRef.current = sceneList.length;
    setGenerating(true);
    const result = await chatsApi.generateScene(
      chatId,
      selectedPose ? { imageId: selectedPose.imageId, wardrobe: poseWardrobe } : undefined,
    );
    if (!result.ok) {
      setGenerating(false);
      toast.push({ title: "Scene failed to queue", description: result.error.message, tone: "error" });
      if (selectedPose !== null) poseChoices.reload();
      return;
    }
    toast.push({ title: "Scene queued", description: "Rendering from the recent conversation." });
    onRefresh();
  };

  // Scene rows are gallery-kind assets, so the gallery delete route does the full
  // job (row + file + pointer cleanup). The strip and the inline transcript moment
  // both derive from the page-owned scene list, so one silent refetch clears the
  // image everywhere at once.
  const confirmDelete = async () => {
    if (!pendingDelete) return;
    setDeleting(true);
    const result = await galleryApi.remove(pendingDelete);
    setDeleting(false);
    if (!result.ok) {
      toast.push({ title: "Delete failed", description: result.error.message, tone: "error" });
      return;
    }
    if (enlarged?.id === pendingDelete) setEnlarged(null);
    setPendingDelete(null);
    toast.push({ title: "Scene deleted", tone: "success" });
    onRefresh();
  };

  /**
   * Recover a failed scene's already-paid-for render onto its own row — no
   * new render, no new charge. This strip is the ONLY place a recoverable
   * failed scene whose anchor message was deleted or rerun-snipped can ever
   * be reached, since the inline transcript moments only ever show an
   * anchored one — so Delete alone here would throw away a paid output with
   * no other recovery path. Refetches the shared scene list on success or an
   * `expired` refusal through the page's own `onRefresh`, the same handle
   * Generate and Delete already use — no second data path.
   */
  const recover = async (imageId: string) => {
    setRecovering((prev) => new Set(prev).add(imageId));
    const result = await ownedImagesApi.recover(imageId);
    setRecovering((prev) => {
      const next = new Set(prev);
      next.delete(imageId);
      return next;
    });
    if (!result.ok) {
      toast.push({ title: imageRecoverFailedTitle, description: result.error.message, tone: "error" });
      // The offer is gone for good — refresh so the tile drops the action
      // rather than offering a recovery that will only refuse again.
      if (result.error.code === "expired") onRefresh();
      return;
    }
    toast.push({ title: imageRecoveredToastTitle, description: "It now shows in the conversation." });
    onRefresh();
  };

  return (
    <div className="flex flex-col gap-3">
      <div className="flex flex-wrap items-start justify-end gap-2">
        {/* Hot-swap profile pick (owner request 2026-07-11): saves on select via
            the state PATCH — no save button. The list is the scene task's
            offered profiles — exactly what resolution accepts, so a stored pick
            can no longer be silently resolved past (capabilities Slice D). */}
        <ImageProfileSelect
          task="scene"
          profiles={sceneProfiles.data}
          value={sceneModel}
          onChange={(profileId) => void changeSceneModel(profileId)}
          disabled={sending || savingSceneModel}
          title={
            sending
              ? "Wait for the reply to finish — the conversation is locked while it streams"
              : "Image model for the next scene."
          }
          className="h-8 w-56 max-w-full text-xs"
          emptyHint="No scene profile is offered."
        />
        {selectedPose === null ? (
          <Button size="sm" className="h-8" disabled={sending || savingSceneModel} onClick={() => setPickingPose(true)}>
            Add pose
          </Button>
        ) : null}
        <Button
          size="sm"
          className="h-8"
          onClick={generate}
          busy={generating}
          disabled={!hasChat || savingSceneModel || poseBlocked}
          title={!hasChat ? "Say something first — the scene is composed from the conversation" : poseProblem}
        >
          Generate scene
        </Button>
      </div>
      {pickingPose ? (
        <ScenePosePicker
          chatId={chatId}
          choices={poseChoices}
          onClose={() => setPickingPose(false)}
          onSelect={(pose) => {
            setSelectedPose(pose);
            setPickingPose(false);
          }}
        />
      ) : null}
      {selectedPose ? (
        <div className="flex flex-wrap items-start gap-3 rounded-card border border-ink-600 p-2">
          <EntityImage imageId={selectedPose.imageId} name={selectedPose.label} className="size-16 rounded-card bg-ink-950 object-contain" />
          <div className="min-w-0 flex-1">
            <p className="truncate text-xs text-paper-300" title={selectedPose.label}>{selectedPose.label}</p>
            <fieldset className="mt-1 text-xs text-paper-400">
              <legend>Character front reference</legend>
              {([
                ["clothed", "Clothed"],
                ["bare", "Unclothed"],
              ] as const).map(([wardrobe, label]) => {
                const reason = currentChoices?.fronts[wardrobe];
                return (
                  <div key={wardrobe} className="mt-1">
                    <label className="inline-flex cursor-pointer items-center gap-1.5">
                      <input
                        type="radio"
                        name={wardrobeGroup}
                        checked={poseWardrobe === wardrobe}
                        disabled={currentChoices === null || Boolean(reason)}
                        onChange={() => setPoseWardrobe(wardrobe)}
                        className="accent-accent-500"
                      />
                      {label}
                    </label>
                    {reason ? <p className="text-paper-500">{reason}</p> : null}
                  </div>
                );
              })}
            </fieldset>
            <div aria-live="polite" className="mt-1 text-xs text-paper-500">
              {poseChoices.error ? (
                <Button size="sm" variant="quiet" onClick={() => poseChoices.reload()}>
                  {poseChoices.error.message}{" "}Retry
                </Button>
              ) : currentChoices?.profileProblem
                ? <p>{currentChoices.profileProblem}</p>
                : currentChoices === null ? <p>Checking reference availability…</p> : null}
            </div>
          </div>
          <div className="flex flex-wrap gap-1">
            <Button size="sm" disabled={sending || savingSceneModel} onClick={() => setPickingPose(true)}>Replace</Button>
            <Button size="sm" variant="quiet" onClick={() => {
              setSelectedPose(null);
              setPoseWardrobe("clothed");
            }}>Clear pose</Button>
          </div>
        </div>
      ) : null}
      {sceneList.length === 0 && !showComposing ? (
        <p className="text-sm text-paper-500">
          No scenes yet. “Generate scene” paints the current moment from your recent exchange.
        </p>
      ) : (
        <div className="flex gap-2.5 overflow-x-auto pb-1">
          {showComposing ? (
            <div className="w-28 shrink-0">
              <PendingSceneTile />
            </div>
          ) : null}
          {sceneList.map((img) => {
            const error = sceneError(img);
            // A selfie is named for its own sender (its recorded cast), never the
            // chat's primary it is filed under; a non-selfie keeps `name`.
            const imageName = img.meta.flavor === "selfie" ? selfieLabels(selfieSenderName(img)).alt : name;
            return (
              <div key={img.id} className="group relative w-28 shrink-0">
                {img.status === "pending" ? (
                  <PendingSceneTile />
                ) : img.status === "failed" ? (
                  <div className="flex aspect-[3/4] w-full flex-col justify-center gap-1.5 rounded-card border border-danger-500/40 bg-ink-950/60 px-2 py-3">
                    <Tag tone="danger" className="self-start">
                      failed
                    </Tag>
                    {img.recoverable ? (
                      <>
                        <p className="text-[11px] leading-snug text-paper-400">{imageRecoverableHint}</p>
                        <Button
                          size="sm"
                          variant="primary"
                          className="self-start"
                          busy={recovering.has(img.id)}
                          onClick={() => void recover(img.id)}
                        >
                          {imageRecoverActionLabel}
                        </Button>
                      </>
                    ) : (
                      <p className="max-h-20 overflow-y-auto text-[11px] break-words text-paper-400" title={error ?? undefined}>
                        {error ?? "The image provider returned an error."}
                      </p>
                    )}
                  </div>
                ) : (
                  <button
                    type="button"
                    onClick={() => setEnlarged({ id: img.id, prompt: img.prompt || null, meta: img.meta, alt: imageName })}
                    aria-label="Enlarge scene image"
                    className="block w-full cursor-pointer overflow-hidden rounded-card border border-ink-600 transition-colors hover:border-accent-500/60"
                  >
                    <EntityImage imageId={img.id} name={imageName} className="aspect-[3/4] w-full" />
                  </button>
                )}
                {img.status !== "pending" ? (
                  // Same `.hover-reveal` idiom as the gallery tiles: hover-gated on
                  // pointer devices, always shown on touch. Deleting also removes the
                  // inline transcript moment — both render from this one list.
                  <button
                    type="button"
                    onClick={() => setPendingDelete(img.id)}
                    aria-label="Delete scene image"
                    disabled={recovering.has(img.id)}
                    className="hover-reveal touch-target absolute top-1 right-1 flex size-6 cursor-pointer items-center justify-center rounded-md border border-ink-600 bg-ink-900/80 text-xs text-paper-300 backdrop-blur-sm transition-opacity hover:border-danger-500 hover:text-danger-300 disabled:cursor-not-allowed disabled:opacity-40"
                  >
                    ✕
                  </button>
                ) : null}
              </div>
            );
          })}
        </div>
      )}

      <ImageLightbox
        imageId={enlarged?.id ?? null}
        alt={enlarged?.alt ?? name}
        prompt={enlarged?.prompt ?? null}
        meta={enlarged?.meta ?? null}
        onClose={() => setEnlarged(null)}
      />

      <ConfirmDialog
        open={pendingDelete !== null}
        onClose={() => setPendingDelete(null)}
        onConfirm={() => void confirmDelete()}
        title="Delete this scene image?"
        busy={deleting}
      >
        This permanently removes the image — from this strip, the conversation, and the Gallery. It can&rsquo;t be undone.
      </ConfirmDialog>
    </div>
  );
}

/** In-progress scene tile: a pulsing placeholder with an explicit "Painting…" label. */
function PendingSceneTile() {
  return (
    <div className="relative aspect-[3/4] w-full overflow-hidden rounded-card border border-ink-600">
      <Skeleton className="absolute inset-0 rounded-none" />
      <span className="absolute inset-x-0 bottom-0 bg-ink-950/80 px-2 py-1 text-center text-[11px] text-paper-300">
        Painting…
      </span>
    </div>
  );
}
