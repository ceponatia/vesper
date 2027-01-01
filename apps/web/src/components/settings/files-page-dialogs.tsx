"use client";

import { useState } from "react";
import { adminFilesApi, type AdminFileEntry } from "@/lib/client/api";
import { useAsyncData } from "@/components/hooks/use-async";
import { Button } from "@/components/ui/button";
import { ConfirmDialog } from "@/components/ui/confirm-dialog";
import { Dialog } from "@/components/ui/dialog";
import { Field } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { Skeleton } from "@/components/ui/skeleton";
import { conflictMessage, deleteConfirmTitle, formatBytes } from "./files-page-copy";
import { breadcrumbSegments, isBlockedDestination } from "./files-page-selection";

export interface PendingDeletePreview {
  files: number;
  folders: number;
  bytes: number;
  truncated: boolean;
}

/** The page supplies the aggregate preview and owns the actual deletion. */
export function DeleteFilesDialog({ preview, onClose, onConfirm, busy }: {
  preview: PendingDeletePreview | null;
  onClose: () => void;
  onConfirm: () => void;
  busy: boolean;
}) {
  return (
    <ConfirmDialog
      open={preview !== null}
      onClose={onClose}
      onConfirm={onConfirm}
      title={preview ? deleteConfirmTitle(preview) : ""}
      busy={busy}
    >
      {preview ? (
        <>
          <p>This cannot be undone.</p>
          {preview.bytes > 0 ? <p className="mt-1">About {formatBytes(preview.bytes)} total.</p> : null}
        </>
      ) : null}
    </ConfirmDialog>
  );
}

/** Mounts fresh per open, so `useState` seeds from an empty name with no effect (the `RenameDialog` shape). */
export function NewFolderDialog({ onClose, onCreate }: { onClose: () => void; onCreate: (name: string) => Promise<string | null> }) {
  const [name, setName] = useState("");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const save = async () => {
    const trimmed = name.trim();
    if (trimmed === "") return;
    setSaving(true);
    const message = await onCreate(trimmed);
    setSaving(false);
    if (message === null) onClose();
    else setError(message);
  };

  return (
    <Dialog
      open
      onClose={() => {
        if (!saving) onClose();
      }}
      title="New folder"
      footer={
        <>
          <Button onClick={onClose} disabled={saving}>
            Cancel
          </Button>
          <Button variant="primary" busy={saving} disabled={name.trim() === ""} onClick={() => void save()}>
            Create
          </Button>
        </>
      }
    >
      <Field label="Folder name" error={error}>
        {(id) => (
          <Input
            id={id}
            value={name}
            maxLength={255}
            onChange={(event) => {
              setName(event.target.value);
              if (error) setError(null);
            }}
            autoFocus
          />
        )}
      </Field>
    </Dialog>
  );
}

/** Mounts fresh per open, so `useState` seeds from the entry's current name with no effect. */
export function RenameEntryDialog({
  entry,
  onClose,
  onRename,
}: {
  entry: AdminFileEntry;
  onClose: () => void;
  onRename: (name: string) => Promise<string | null>;
}) {
  const [name, setName] = useState(entry.name);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const save = async () => {
    const trimmed = name.trim();
    if (trimmed === "" || trimmed === entry.name) return;
    setSaving(true);
    const message = await onRename(trimmed);
    setSaving(false);
    if (message === null) onClose();
    else setError(message);
  };

  return (
    <Dialog
      open
      onClose={() => {
        if (!saving) onClose();
      }}
      title={`Rename ${entry.kind === "folder" ? "folder" : "file"}`}
      footer={
        <>
          <Button onClick={onClose} disabled={saving}>
            Cancel
          </Button>
          <Button
            variant="primary"
            busy={saving}
            disabled={name.trim() === "" || name.trim() === entry.name}
            onClick={() => void save()}
          >
            Save
          </Button>
        </>
      }
    >
      <Field label={`${entry.kind === "folder" ? "Folder" : "File"} name`} error={error}>
        {(id) => (
          <Input
            id={id}
            value={name}
            maxLength={255}
            onChange={(event) => {
              setName(event.target.value);
              if (error) setError(null);
            }}
            autoFocus
          />
        )}
      </Field>
    </Dialog>
  );
}

/**
 * The accessible half of the move feature (docs: drag-onto-folder is a
 * shortcut, this picker is not): navigate the tree from the Files root with
 * the existing `list` call, and confirm. Folders in the current selection can
 * never be entered or picked, since a folder must not move into itself or
 * into its own descendant.
 */
export function MoveToDialog({
  sourcePaths,
  onClose,
  onMove,
}: {
  sourcePaths: string[];
  onClose: () => void;
  onMove: (destination: string) => Promise<boolean>;
}) {
  const [browsePath, setBrowsePath] = useState("");
  const listing = useAsyncData(() => adminFilesApi.list(browsePath), [browsePath]);
  const [moving, setMoving] = useState(false);

  const folders = (listing.data?.entries ?? []).filter((entry) => entry.kind === "folder");
  const crumbs = breadcrumbSegments(browsePath);
  const blocked = isBlockedDestination(browsePath, sourcePaths);

  const confirm = async () => {
    setMoving(true);
    const ok = await onMove(browsePath);
    setMoving(false);
    if (ok) onClose();
  };

  return (
    <Dialog
      open
      onClose={() => {
        if (!moving) onClose();
      }}
      title="Move to…"
      size="lg"
      footer={
        <>
          <Button onClick={onClose} disabled={moving}>
            Cancel
          </Button>
          <Button variant="primary" busy={moving} disabled={blocked} onClick={() => void confirm()}>
            Move here
          </Button>
        </>
      }
    >
      <div className="flex min-h-9 flex-wrap items-center gap-1 rounded-md border border-ink-600 bg-ink-900/40 px-2 py-1 text-sm">
        <button type="button" className="rounded px-2 py-1 text-paper-300 hover:bg-ink-700 hover:text-paper-100" onClick={() => setBrowsePath("")}>
          Files
        </button>
        {crumbs.map((crumb) => (
          <span key={crumb.path} className="flex items-center gap-1">
            <span className="text-paper-600">/</span>
            <button
              type="button"
              className="max-w-40 truncate rounded px-2 py-1 text-paper-300 hover:bg-ink-700 hover:text-paper-100"
              onClick={() => setBrowsePath(crumb.path)}
            >
              {crumb.name}
            </button>
          </span>
        ))}
      </div>

      <p className="mt-2 text-xs text-paper-500">
        Destination: <span className="text-paper-300">{browsePath === "" ? "Files (root)" : browsePath}</span>
      </p>

      {listing.error ? (
        <p className="mt-2 text-xs text-danger-300" role="alert">
          {listing.error.message}
        </p>
      ) : null}

      <div className="mt-3 max-h-72 overflow-y-auto rounded-md border border-ink-600">
        {listing.loading ? (
          <div className="p-4">
            <Skeleton className="h-8 w-full" />
          </div>
        ) : folders.length === 0 ? (
          <div className="px-4 py-6 text-center text-sm text-paper-500">No subfolders here.</div>
        ) : (
          folders.map((folder) => {
            const folderBlocked = isBlockedDestination(folder.path, sourcePaths);
            return (
              <button
                key={folder.path}
                type="button"
                disabled={folderBlocked}
                onClick={() => setBrowsePath(folder.path)}
                className="flex w-full items-center justify-between border-b border-ink-700 px-3 py-2 text-left text-sm text-paper-200 last:border-b-0 hover:bg-ink-700 disabled:cursor-not-allowed disabled:text-paper-600 disabled:hover:bg-transparent"
              >
                <span className="truncate">{folder.name}/</span>
                {folderBlocked ? <span className="text-xs text-paper-500">selected</span> : null}
              </button>
            );
          })
        )}
      </div>
    </Dialog>
  );
}

/** The replace-on-upload conflict: Replace / Skip / Replace all, resolving the promise `askConflict` handed out. */
export function UploadConflictDialog({
  relativePath,
  onSkip,
  onReplace,
  onReplaceAll,
}: {
  relativePath: string;
  onSkip: () => void;
  onReplace: () => void;
  onReplaceAll: () => void;
}) {
  return (
    <Dialog
      open
      onClose={onSkip}
      title="File already exists"
      footer={
        <>
          <Button onClick={onSkip}>Skip</Button>
          <Button onClick={onReplaceAll}>Replace all</Button>
          <Button variant="primary" onClick={onReplace}>
            Replace
          </Button>
        </>
      }
    >
      <p>{conflictMessage(relativePath)} Replace it, skip it, or replace every later collision in this upload too.</p>
    </Dialog>
  );
}
