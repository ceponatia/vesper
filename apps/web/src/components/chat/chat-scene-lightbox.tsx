"use client";

import type { ImageRecord } from "@/lib/client/api";
import { ImageLightbox } from "@/components/ui/image-lightbox";
import { CollectionImageLightbox } from "@/components/ui/image-lightbox-collection";
import { selfieLabels, selfieSenderName } from "./scene-moment-attribution";

/** Both thumbnail surfaces use this conversation's list in history order. */
export function ChatSceneLightbox({ activeId, name, scenes, onSelect, onClose }: {
  activeId: string;
  name: string;
  scenes: readonly ImageRecord[];
  onSelect: (id: string) => void;
  onClose: () => void;
}) {
  const selected = scenes.find((row) => row.id === activeId);
  if (!selected) return null;
  const altFor = (row: (typeof scenes)[number]) =>
    row.meta.flavor === "selfie" ? selfieLabels(selfieSenderName(row)).alt : name;
  // Failed transcript tiles still open their diagnostic; they're not treated as photos.
  if (selected.status !== "ready") return (
    <ImageLightbox imageId={selected.id} alt={altFor(selected)} prompt={selected.prompt || null} onClose={onClose} />
  );
  return (
    <CollectionImageLightbox activeId={activeId} onSelect={onSelect} onClose={onClose}
      images={scenes.filter((row) => row.status === "ready").map((row) => ({
        id: row.id, alt: altFor(row), prompt: row.prompt || null, meta: row.meta,
      }))} />
  );
}
