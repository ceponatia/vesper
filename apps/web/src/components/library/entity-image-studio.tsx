"use client";

import { useEffect, useRef, useState } from "react";
import { ITEM_REFERENCE_UPLOAD_DATA_URL_MAX_CHARS } from "@/contracts/images/item-references";
import { itemsApi, locationsApi, type ImageRecord } from "@/lib/client/api";
import { useAsyncData } from "@/components/hooks/use-async";
import { usePollWhile } from "@/components/hooks/use-poll-while";
import { Button } from "@/components/ui/button";
import { cx } from "@/components/ui/cx";
import { EntityImage } from "@/components/ui/entity-image";
import { ImageLightbox } from "@/components/ui/image-lightbox";
import { useToast } from "@/components/ui/toast";

const POLL_MS = 3000;
const ACCEPTED_MIME_TYPES = ["image/jpeg", "image/png", "image/webp", "image/avif"];
const MAX_REFERENCE_BYTES = Math.floor((ITEM_REFERENCE_UPLOAD_DATA_URL_MAX_CHARS - 32) / 4) * 3;
const REFERENCE_SIZE_LABEL = (MAX_REFERENCE_BYTES / (1024 * 1024)).toFixed(1);

function readPhoto(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    const unreadable = () => reject(new Error("Could not read that photo."));
    reader.onload = () => {
      if (typeof reader.result === "string") resolve(reader.result);
      else unreadable();
    };
    reader.onerror = unreadable;
    reader.onabort = unreadable;
    reader.readAsDataURL(file);
  });
}

interface StudioSnapshot {
  image: ImageRecord | null;
  referenceImageId?: string | null;
  job?: { id: string; status: "pending" | "ready" | "failed" };
}

export interface EntityImageStudioProps {
  entityKind: "item" | "location";
  entityId: string;
  name: string;
  /** The entity's current canonical image id (from its detail row), or null. */
  imageId: string | null;
  /** Called when a fresh image is ready — the parent refetches the entity. */
  onImageChanged: () => void;
}

/**
 * Minimal image studio for library items/locations
 * (docs/images/pipelines/entity-images.md): one canonical image from generation or an explicit item photo choice, a
 * Generate/Regenerate button, and click-to-enlarge. Items can save a private
 * reference photo in a separate slot. Generation runs as a background job,
 * so leaving the page never interrupts it; this view polls until it lands.
 */
export function EntityImageStudio({ entityKind, entityId, name, imageId, onImageChanged }: EntityImageStudioProps) {
  const isItem = entityKind === "item";
  const toast = useToast();
  const [itemJobId, setItemJobId] = useState<string>();
  const latest = useAsyncData<StudioSnapshot>(
    () => isItem ? itemsApi.image(entityId, itemJobId) : locationsApi.image(entityId),
    [entityKind, entityId, itemJobId],
  );
  const [generating, setGenerating] = useState(false);
  const [enlarged, setEnlarged] = useState(false);
  const [referenceEnlarged, setReferenceEnlarged] = useState(false);
  const [referenceWrite, setReferenceWrite] = useState<"upload" | "remove" | "publish" | null>(null);
  const fileInput = useRef<HTMLInputElement>(null);
  const actionInFlight = useRef(false);
  const referenceImageId = latest.data?.referenceImageId;
  const referenceUnavailable = latest.loading || latest.error !== null || referenceImageId === undefined;

  const row = latest.data?.image ?? null;
  const pending = generating || row?.status === "pending";
  const { reload } = latest; // stable (useAsyncData memoizes it)

  // The latest row id present when we kicked off — a fresh row with a different
  // id reaching a terminal status means our generation finished (handles the
  // fast demo path where it never visibly sits in `pending`).
  const [startRowId, setStartRowId] = useState<string | null>(null);
  const [settlement, setSettlement] = useState<{ status: "ready" | "failed" } | null>(null);
  const onChangedRef = useRef(onImageChanged);
  const toastRef = useRef(toast);
  useEffect(() => {
    onChangedRef.current = onImageChanged;
    toastRef.current = toast;
  });

  // Poll the row while a generation is in flight.
  usePollWhile(pending, () => reload({ silent: true }), POLL_MS);

  // Match the exact item job, including when recovery reuses an old image row.
  // Locations keep their existing newest-attempt read. Reconcile local UI state
  // from this request snapshot before the effect notifies external consumers.
  const itemJob = latest.data?.job;
  const settledStatus = isItem
    ? itemJob && itemJob.id === itemJobId && itemJob.status !== "pending" ? itemJob.status : null
    : row && row.id !== startRowId && row.status !== "pending" ? row.status : null;
  if (generating && settledStatus) {
    setGenerating(false);
    setItemJobId(undefined);
    setSettlement({ status: settledStatus });
  }

  useEffect(() => {
    if (!settlement) return;
    if (settlement.status === "ready") {
      onChangedRef.current();
    } else {
      toastRef.current.push({
        title: "Image generation failed",
        description: "Try generating again.",
        tone: "error",
      });
    }
  }, [settlement]);

  const generate = async () => {
    if (actionInFlight.current || pending || (isItem && referenceUnavailable)) return;
    actionInFlight.current = true;
    setStartRowId(row?.id ?? null);
    setGenerating(true);
    const title = "Couldn't start generation";
    if (isItem) {
      const result = await itemsApi.generateImage(entityId, referenceImageId ?? null);
      actionInFlight.current = false;
      if (result.ok) {
        setItemJobId(result.data.jobId);
        return;
      }
      if (result.error.status === 409) reload();
      toast.push({ title, description: result.error.message, tone: "error" });
    } else {
      const result = await locationsApi.generateImage(entityId);
      actionInFlight.current = false;
      if (result.ok) {
        reload({ silent: true });
        return;
      }
      toast.push({ title, description: result.error.message, tone: "error" });
    }
    setGenerating(false);
    setStartRowId(null);
  };

  const updateReference = async (file?: File) => {
    if (actionInFlight.current || pending || referenceUnavailable || referenceImageId === undefined) return;
    if (file && (!ACCEPTED_MIME_TYPES.includes(file.type) || file.size > MAX_REFERENCE_BYTES)) {
      toast.push({ title: `Choose a JPEG, PNG, WebP, or AVIF up to ${REFERENCE_SIZE_LABEL} MB`, tone: "error" });
      return;
    }
    if (!file && referenceImageId === null) return;
    actionInFlight.current = true;
    setReferenceWrite(file ? "upload" : "remove");
    try {
      const result = file
        ? await itemsApi.uploadImageReference(entityId, { dataUrl: await readPhoto(file), expectedImageId: referenceImageId })
        : referenceImageId === null ? null : await itemsApi.removeImageReference(entityId, referenceImageId);
      if (result?.ok) {
        setReferenceEnlarged(false);
        // Refresh confirmed state before permitting a render. Never interpret
        // an unavailable or stale read as a request to generate from text.
        reload();
      } else if (result && !result.ok) {
        if (result.error.status === 409 || result.error.status === 0 || result.error.status >= 500) reload();
        toast.push({ title: "Couldn't update the reference photo", description: result.error.message, tone: "error" });
      }
    } catch (error) {
      toast.push({
        title: "Couldn't read the reference photo",
        description: error instanceof Error ? error.message : undefined,
        tone: "error",
      });
    } finally {
      actionInFlight.current = false;
      setReferenceWrite(null);
    }
  };

  const publishReference = async () => {
    if (actionInFlight.current || referenceUnavailable || !referenceImageId) return;
    actionInFlight.current = true;
    setReferenceWrite("publish");
    try {
      const result = await itemsApi.publishImageReference(entityId, {
        expectedReferenceImageId: referenceImageId, expectedItemImageId: imageId,
      });
      if (result.ok) {
        // A prior render may still settle, but can no longer publish. Stop
        // watching that job in this tab and reload the authoritative pointers.
        setGenerating(false);
        setItemJobId(undefined);
        setStartRowId(null);
        setSettlement(null);
        reload();
        onImageChanged();
        toast.push({ title: "Item image updated" });
      } else {
        if (result.error.status === 409) {
          reload();
          onImageChanged();
        }
        toast.push({ title: "Couldn't use the reference photo", description: result.error.message, tone: "error" });
      }
    } finally {
      actionInFlight.current = false;
      setReferenceWrite(null);
    }
  };

  const frame = entityKind === "item" ? "aspect-square w-44" : "aspect-[3/2] w-64";
  const failed = !pending && row?.status === "failed";

  return (
    <div className="flex flex-col gap-4">
      <div className="flex flex-wrap items-start gap-5">
        <button
          type="button"
          onClick={() => imageId && setEnlarged(true)}
          disabled={!imageId || (!isItem && pending)}
          aria-label={imageId ? "Enlarge image" : undefined}
          className="cursor-pointer rounded-card disabled:cursor-default"
        >
          {pending && (!isItem || !imageId) ? (
            <div
              className={cx(
                "flex items-center justify-center rounded-card border border-dashed border-ink-600 text-sm text-paper-500",
                frame,
              )}
            >
              Painting…
            </div>
          ) : (
            <EntityImage
              imageId={imageId}
              name={name}
              className={cx("rounded-card border border-ink-600 text-3xl", frame)}
            />
          )}
        </button>
        <div className="flex max-w-sm flex-col gap-2">
          <h3 className="text-xs font-medium tracking-wide text-paper-400 uppercase">{isItem ? "Library image" : "Image"}</h3>
          <p className="text-sm text-paper-400">
            {isItem
              ? "Generate a clean image, or use your uploaded photo as the library image."
              : "An establishing shot generated from this location’s fields — landscape or interior by its scale."}
          </p>
          <div className="flex flex-wrap items-start gap-2">
            <Button
              variant="primary"
              onClick={generate}
              busy={pending}
              disabled={isItem && (referenceUnavailable || referenceWrite !== null)}
              className="w-fit"
            >
              {isItem && referenceImageId ? "Generate from reference" : imageId ? "Regenerate" : "Generate image"}
            </Button>
            {isItem && referenceImageId ? (
              <Button
                onClick={publishReference}
                busy={referenceWrite === "publish"}
                disabled={referenceUnavailable || referenceWrite !== null}
                className="w-fit"
              >
                Use as item image
              </Button>
            ) : null}
          </div>
          {pending ? <p className="text-xs text-paper-500">Working — this can take a minute…</p> : null}
          {failed ? <p className="text-xs text-danger-300">Last attempt failed — try again.</p> : null}
        </div>
      </div>

      {isItem ? (
        <section aria-label="Reference photo" className="flex flex-wrap items-start gap-5 border-t border-ink-600 pt-4">
          {!referenceUnavailable && referenceImageId ? (
            <button
              type="button"
              aria-label="Enlarge reference photo"
              onClick={() => setReferenceEnlarged(true)}
              className="cursor-pointer rounded-card"
            >
              <EntityImage imageId={referenceImageId} name={name} alt="Reference photo" className="aspect-square w-44 rounded-card border border-ink-600" />
            </button>
          ) : null}
          <div className="flex max-w-sm flex-col gap-2">
            <h3 className="text-xs font-medium tracking-wide text-paper-400 uppercase">Reference photo (optional)</h3>
            <p className="text-sm text-paper-400">
              The reference stays private. Generate to send it to the image model, or make a separate copy for the library without generating.
            </p>
            {latest.loading ? <p role="status" className="text-xs text-paper-500">Loading reference photo…</p> : null}
            {latest.error ? (
              <div className="flex items-center gap-2">
                <p role="status" className="text-xs text-danger-300">Couldn’t load the reference photo.</p>
                <Button size="sm" onClick={() => reload()}>Retry</Button>
              </div>
            ) : null}
            <input
              ref={fileInput}
              type="file"
              accept={ACCEPTED_MIME_TYPES.join(",")}
              className="hidden"
              onChange={(event) => {
                const file = event.currentTarget.files?.[0];
                event.currentTarget.value = "";
                if (file) void updateReference(file);
              }}
            />
            <div className="flex flex-wrap gap-2">
              <Button
                onClick={() => fileInput.current?.click()}
                busy={referenceWrite === "upload"}
                disabled={referenceUnavailable || referenceWrite !== null || pending}
              >
                {referenceImageId ? "Replace photo" : "Upload photo"}
              </Button>
              {referenceImageId ? (
                <Button
                  variant="quiet"
                  onClick={() => void updateReference()}
                  busy={referenceWrite === "remove"}
                  disabled={referenceUnavailable || referenceWrite !== null || pending}
                >
                  Remove photo
                </Button>
              ) : null}
            </div>
          </div>
          <ImageLightbox
            imageId={referenceEnlarged ? referenceImageId ?? null : null}
            alt={`${name} reference photo`}
            onClose={() => setReferenceEnlarged(false)}
          />
        </section>
      ) : null}

      <ImageLightbox imageId={enlarged ? imageId : null} alt={name} onClose={() => setEnlarged(false)} />
    </div>
  );
}
