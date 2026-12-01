"use client";

import { useRef, useState } from "react";
import type { ScenePoseChoices } from "@/contracts/images/scene-pose";
import { useToast } from "@/components/ui/toast";
import { Button } from "@/components/ui/button";
import { Dialog } from "@/components/ui/dialog";
import { EntityImage } from "@/components/ui/entity-image";
import { ErrorState } from "@/components/ui/error-state";
import { Skeleton } from "@/components/ui/skeleton";
import type { AsyncState } from "@/components/hooks/use-async";
import { chatsApi } from "@/lib/client/api";
import { readReferenceImageFile, REFERENCE_IMAGE_FILE_ACCEPT } from "@/lib/client/reference-image-file";

export interface SelectedScenePose {
  imageId: string;
  label: string;
}

/** Selects a library image or saves a new one. It never starts a render. */
export function ScenePosePicker({ chatId, choices, onSelect, onClose }: {
  chatId: string;
  choices: AsyncState<ScenePoseChoices | null>;
  onSelect: (pose: SelectedScenePose) => void;
  onClose: () => void;
}) {
  const uploadRef = useRef<HTMLInputElement>(null);
  const toast = useToast();
  const [uploading, setUploading] = useState(false);
  const upload = async (file: File) => {
    setUploading(true);
    const read = await readReferenceImageFile(file);
    if (!read.ok) {
      toast.push({ title: "Upload failed", description: read.error, tone: "error" });
      setUploading(false);
      return;
    }
    const result = await chatsApi.uploadScenePose(chatId, { dataUrl: read.dataUrl, fileName: file.name });
    setUploading(false);
    if (!result.ok) {
      toast.push({ title: "Upload failed", description: result.error.message, tone: "error" });
      return;
    }
    onSelect({ imageId: result.data.imageId, label: file.name });
  };
  const close = () => {
    if (!uploading) onClose();
  };

  return (
    <Dialog
      open
      title="Choose a pose"
      size="lg"
      onClose={close}
      footer={
        <>
          <Button size="sm" disabled={uploading} onClick={close}>Cancel</Button>
          <Button size="sm" variant="primary" busy={uploading} onClick={() => uploadRef.current?.click()}>
            Upload pose
          </Button>
        </>
      }
    >
      <input
        ref={uploadRef}
        type="file"
        accept={REFERENCE_IMAGE_FILE_ACCEPT}
        aria-label="Upload pose image"
        className="hidden"
        onChange={(event) => {
          const file = event.currentTarget.files?.[0];
          event.currentTarget.value = "";
          if (file) void upload(file);
        }}
      />
      {choices.error ? <ErrorState error={choices.error} onRetry={() => choices.reload()} /> : null}
      {choices.loading ? <Skeleton className="h-20 w-full" /> : null}
      {!choices.loading && !choices.error && choices.data ? (
        choices.data.uploads.length === 0
          ? <p className="text-paper-500">No saved poses yet.</p>
          : (
            <ul className="grid grid-cols-2 gap-2 sm:grid-cols-3">
              {choices.data.uploads.map((pose) => {
                const label = pose.originalName ?? "Saved pose";
                return (
                  <li key={pose.imageId} className="min-w-0">
                    <button
                      type="button"
                      disabled={uploading}
                      className="w-full rounded-card border border-ink-600 p-1.5 text-left hover:border-accent-500/60"
                      onClick={() => onSelect({ imageId: pose.imageId, label })}
                    >
                      <EntityImage imageId={pose.imageId} name={label} alt="" className="aspect-square w-full rounded-card bg-ink-950 object-contain" />
                      <span className="mt-1 block truncate text-xs" title={label}>{label}</span>
                    </button>
                  </li>
                );
              })}
            </ul>
          )
      ) : null}
    </Dialog>
  );
}
