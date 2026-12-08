"use client";

import { useState } from "react";
import { imageUrl, type ImageRecord } from "@/lib/client/api";
import { ImageLightbox } from "./image-lightbox";
import { lightboxCollectionPosition } from "./image-lightbox-state";

export interface LightboxCollectionImage {
  id: string;
  alt: string;
  caption?: string | null;
  prompt?: string | null;
  meta?: ImageRecord["meta"] | null;
}

/** Callers supply only the ordered images in the current context. Mount for one open session. */
export function CollectionImageLightbox({
  activeId, images, onSelect, onClose, hasMore, loadingMore, onLoadNext,
}: {
  activeId: string;
  images: readonly LightboxCollectionImage[];
  onSelect: (id: string) => void;
  onClose: () => void;
  hasMore?: boolean;
  loadingMore?: boolean;
  onLoadNext?: () => void;
}) {
  const [unavailable, setUnavailable] = useState<ReadonlySet<string>>(() => new Set());
  const position = lightboxCollectionPosition(images, activeId, unavailable);
  if (!position) return null;
  const { current, previous, next, index, count } = position;
  return (
    <ImageLightbox
      imageId={current.id}
      src={`${imageUrl(current.id)}?preview=live`}
      alt={current.alt}
      caption={current.caption}
      prompt={current.prompt}
      meta={current.meta}
      onClose={onClose}
      collectionPosition={count > 1 || hasMore ? { index, total: hasMore ? null : count, loading: loadingMore } : undefined}
      onPrevious={previous ? () => onSelect(previous.id) : undefined}
      onNext={next ? () => onSelect(next.id) : hasMore && !loadingMore ? onLoadNext : undefined}
      onImageStatusChange={(status) => {
        if (status === "loading") return;
        setUnavailable((previousUnavailable) => {
          const failed = status === "failed";
          if (previousUnavailable.has(current.id) === failed) return previousUnavailable;
          const updated = new Set(previousUnavailable);
          if (failed) updated.add(current.id);
          else updated.delete(current.id);
          return updated;
        });
      }}
    />
  );
}
