import { useState } from "react";
import type { ImageGeneratorLayerizeManifest } from "@/contracts/images/image-generator-layerize";
import { imageGeneratorApi, imageUrl } from "@/lib/client/api";
import { Button } from "@/components/ui/button";
import { imageGeneratorRecoverableHint, imageGeneratorRecoverActionLabel } from "./image-generator-copy";

/** The dashed placeholder every absent image renders as. */
export const MISSING_IMAGE_TILE =
  "flex aspect-[3/4] w-full items-center justify-center rounded-card border border-dashed border-ink-600 px-2 text-center text-[11px] text-paper-600";

/**
 * One recorded image, shown whole and enlargeable. A run outlives the assets
 * it cites — deleting an input image leaves the record intact — so a tile
 * whose asset is gone says so beside the id instead of rendering broken.
 */
export function RecordedImage({
  imageId,
  label,
  lazy = false,
  onEnlarge,
}: {
  imageId: string;
  label: string;
  lazy?: boolean;
  onEnlarge: (imageId: string) => void;
}) {
  const [missingId, setMissingId] = useState<string | null>(null);
  // Render-adjust: a different id is a different question, so re-ask it.
  if (missingId !== null && missingId !== imageId) setMissingId(null);
  const gone = missingId === imageId;
  if (gone) {
    return <div className={MISSING_IMAGE_TILE}>this image no longer exists</div>;
  }
  return (
    <button
      type="button"
      aria-label={`Enlarge ${label}`}
      className="block w-full cursor-pointer overflow-hidden rounded-card border border-ink-600"
      onClick={() => onEnlarge(imageId)}
    >
      {/* eslint-disable-next-line @next/next/no-img-element -- local asset route; an input must be judged whole */}
      <img
        alt={label}
        src={imageUrl(imageId)}
        loading={lazy ? "lazy" : undefined}
        className="aspect-[3/4] w-full bg-ink-950 object-contain"
        onError={() => setMissingId(imageId)}
      />
    </button>
  );
}

const DOWNLOAD_CLASS = "touch-target inline-flex h-7 items-center rounded-md px-2.5 text-xs text-paper-300 hover:bg-ink-800 hover:text-paper-100";

function LayerizeFile({
  imageId,
  label,
  onEnlarge,
}: {
  imageId: string;
  label: string;
  onEnlarge: (imageId: string) => void;
}) {
  return (
    <>
      <RecordedImage imageId={imageId} label={label} onEnlarge={onEnlarge} lazy />
      <div className="flex flex-wrap items-center justify-between gap-x-2">
        <h3 className="min-w-0 flex-1 text-xs break-words text-paper-300">{label}</h3>
        <a href={imageUrl(imageId)} download className={DOWNLOAD_CLASS} aria-label={`Download ${label}`}>
          Download
        </a>
      </div>
    </>
  );
}

export function LayerizeResults({
  runId,
  manifest,
  live,
  onEnlarge,
}: {
  runId: string;
  manifest: ImageGeneratorLayerizeManifest | null;
  live: boolean;
  onEnlarge: (imageId: string) => void;
}) {
  return (
    <section className="flex flex-col gap-3 sm:col-span-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="prose-display text-lg">Layerize results</h2>
        {manifest !== null ? (
          <a href={imageGeneratorApi.runs.layerizeManifestUrl(runId)} download className={DOWNLOAD_CLASS}>
            Download manifest (JSON)
          </a>
        ) : null}
      </div>
      {manifest === null ? (
        <p role="status" className="text-sm text-paper-400">
          {live ? "Waiting for the base image and layers…" : "No layer set is available."}
        </p>
      ) : (
        <>
          <p className="text-xs text-paper-400">
            {`Canvas ${String(manifest.canvas.width)} × ${String(manifest.canvas.height)} px`}
          </p>
          <ol className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-4">
            <li className="flex min-w-0 flex-col gap-1">
              <LayerizeFile imageId={manifest.baseImageId} label="Base image" onEnlarge={onEnlarge} />
            </li>
            {manifest.layers.map((layer) => (
              <li key={layer.imageId} className="flex min-w-0 flex-col gap-1">
                <LayerizeFile
                  imageId={layer.imageId}
                  label={`Layer ${String(layer.order)}${layer.name ? ` · ${layer.name}` : ""}`}
                  onEnlarge={onEnlarge}
                />
                {layer.description ? <p className="text-xs break-words text-paper-400">{layer.description}</p> : null}
              </li>
            ))}
          </ol>
        </>
      )}
    </section>
  );
}

/**
 * The tile a failed pass shows when its paid Civitai render can still be
 * fetched again with no new charge (`output.recoverable`, server-computed).
 * One shape for both the multi-output grid's failed tile and a one-image
 * run's own result area, so the offer reads the same wherever it appears.
 */
export function RecoverableOutputTile({ busy, onRecover }: { busy: boolean; onRecover: () => void }) {
  return (
    <div className="flex aspect-[3/4] w-full flex-col items-center justify-center gap-2 rounded-card border border-dashed border-ink-600 p-3 text-center">
      <p className="text-[11px] text-paper-500">{imageGeneratorRecoverableHint}</p>
      <Button size="sm" variant="primary" busy={busy} onClick={onRecover}>
        {imageGeneratorRecoverActionLabel}
      </Button>
    </div>
  );
}
