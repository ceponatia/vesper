"use client";

import { useMemo, useState, type DragEvent } from "react";
import { adminFilesApi, meApi, type AdminFileEntry } from "@/lib/client/api";
import { useAsyncData } from "@/components/hooks/use-async";
import { PageContainer } from "@/components/shell/app-shell";
import { Button } from "@/components/ui/button";
import { cx } from "@/components/ui/cx";
import { ImageLightbox } from "@/components/ui/image-lightbox";
import { Skeleton } from "@/components/ui/skeleton";
import { useToast } from "@/components/ui/toast";
import type { MediaPreviewKind } from "@/lib/media-preview";
import {
  batchUploadLabel,
  deleteResultToast,
  formatBytes,
  formatDate,
  moveResultToast,
} from "./files-page-copy";
import { previewKindForEntry } from "./files-page-preview";
import {
  ADMIN_FILES_DRAG_TYPE,
  breadcrumbSegments,
  dragSourcePaths,
  hasFolder,
  isAllSelected,
  isBlockedDestination,
  isBlockedDragDestination,
  isSelectionPartial,
  parentPathFor,
  parseDragPayload,
  toggleAllSelection,
  toggleSelected,
  visibleSelection,
} from "./files-page-selection";
import { useFilesPageUpload } from "./use-files-page-upload";
import {
  DeleteFilesDialog, MoveToDialog, NewFolderDialog, RenameEntryDialog, UploadConflictDialog,
  type PendingDeletePreview,
} from "./files-page-dialogs";

/**
 * `/settings/files` (docs/admin-files.md): an owner-admin-only temporary file
 * share. This page owns directory state, multi-select, bulk delete/move,
 * drag-onto-folder move, and when dialogs open. The upload hook owns the
 * external picker/drop batch (including whole dropped folders) and its conflict
 * resolver; the dialog module renders the form and confirm surfaces.
 * Pure selection, copy, and dropped-directory helpers have adjacent tests.
 */

interface PendingDelete {
  paths: string[];
  /** Whether the selection actually contains a folder — sent as `recursive` only then. */
  recursive: boolean;
  preview: PendingDeletePreview;
}

/** The file currently open in the shared lightbox, and which element plays it. */
interface OpenFilePreview {
  path: string;
  name: string;
  media: MediaPreviewKind;
}

export function FilesPage() {
  const me = useAsyncData(() => meApi.get(), []);
  const toast = useToast();

  const [pathValue, setPathValue] = useState("");
  const [actionError, setActionError] = useState<string | null>(null);
  const directory = useAsyncData(() => adminFilesApi.list(pathValue), [pathValue]);
  const {
    inputRef, upload, uploadBatchActive, conflict, answerConflict, showDropOverlay,
    onPickFiles, onTableDragEnter, onTableDragOver, onTableDragLeave, onTableDrop,
  } = useFilesPageUpload({ pathValue, setActionError, reloadDirectory: directory.reload });

  const [selected, setSelected] = useState<ReadonlySet<string>>(new Set());
  const [newFolderOpen, setNewFolderOpen] = useState(false);
  const [renameTarget, setRenameTarget] = useState<AdminFileEntry | null>(null);
  const [moveOpen, setMoveOpen] = useState(false);
  const [movePaths, setMovePaths] = useState<string[]>([]);
  const [movingToParent, setMovingToParent] = useState(false);
  const [previewPaths, setPreviewPaths] = useState<string[] | null>(null);
  const [pendingDelete, setPendingDelete] = useState<PendingDelete | null>(null);
  const [deleting, setDeleting] = useState(false);
  const [openPreview, setOpenPreview] = useState<OpenFilePreview | null>(null);

  /**
   * Paths of the drag in flight — state rather than a ref, because this
   * genuinely drives rendering: it decides which drop targets light up, and
   * `dataTransfer.getData` stays empty until the drop. A ref here made the
   * highlight depend on a value React was not tracking, which is exactly what
   * `react-hooks/refs` objects to.
   */
  const [dragPaths, setDragPaths] = useState<string[]>([]);
  // Same-tab record of what a row's own drag is carrying, used only for the
  // hover highlight. The drop handlers below re-derive the authoritative list
  // from `dataTransfer` itself, which also works for a drag that began in
  // another tab (where this would stay empty).
  const [dragOverTargetPath, setDragOverTargetPath] = useState<string | null>(null);

  const isAdmin = me.data?.role === "admin";
  const entries = directory.data?.entries ?? [];
  const visibleError = actionError ?? directory.error?.message ?? me.error?.message ?? null;

  const breadcrumbs = useMemo(() => breadcrumbSegments(pathValue), [pathValue]);
  const parentPath = parentPathFor(pathValue);
  const selectedVisible = visibleSelection(entries, selected);
  const allSelected = isAllSelected(entries, selected);
  const partialSelected = isSelectionPartial(entries, selected);

  const navigate = (target: string) => {
    setActionError(null);
    setSelected(new Set());
    setOpenPreview(null);
    setPathValue(target);
  };

  const toggleRow = (path: string) => setSelected((previous) => toggleSelected(previous, path));
  const toggleAllRows = () => setSelected((previous) => toggleAllSelection(entries, previous));

  // --- Create / rename ------------------------------------------------------

  /**
   * Returns an error message on failure, `null` on success — never the page
   * banner. `NewFolderDialog`/`RenameEntryDialog` render the message inline
   * via `Field` (docs/ui/conventions.md §Forms and drafts) while staying
   * open: the dialog sits fixed over the banner, so a refusal written there
   * (a duplicate name, say) was invisible to the owner.
   */
  const createFolder = async (name: string): Promise<string | null> => {
    const result = await adminFilesApi.createFolder(pathValue, name);
    if (!result.ok) return result.error.message;
    directory.reload();
    return null;
  };

  const renameEntry = async (entry: AdminFileEntry, name: string): Promise<string | null> => {
    const result = await adminFilesApi.rename(entry.path, name);
    if (!result.ok) return result.error.message;
    directory.reload();
    return null;
  };

  // --- Delete: preview -> ConfirmDialog -> deleteMany ------------------------
  // Every delete, single row or bulk, goes through this one door
  // (`deleteMany` with one path for a row) so the one-row case cannot drift
  // from the multi-row one.

  const askDelete = async (paths: string[]) => {
    if (paths.length === 0) return;
    setActionError(null);
    setPreviewPaths(paths);
    const recursive = hasFolder(entries.filter((entry) => paths.includes(entry.path)));
    const result = await adminFilesApi.deletePreview(paths);
    setPreviewPaths(null);
    if (!result.ok) {
      setActionError(result.error.message);
      return;
    }
    setPendingDelete({ paths, recursive, preview: result.data });
  };

  const confirmDelete = async () => {
    if (!pendingDelete) return;
    setDeleting(true);
    const result = await adminFilesApi.deleteMany(pendingDelete.paths, pendingDelete.recursive);
    setDeleting(false);
    if (!result.ok) {
      toast.push({ title: "Delete failed", description: result.error.message, tone: "error" });
      return;
    }
    setPendingDelete(null);
    setSelected(new Set());
    toast.push(deleteResultToast(result.data.deleted, result.data.failures));
    directory.reload();
  };

  // --- Move: picker, drag-onto-folder, and "Move to parent" ------------------

  const performMove = async (paths: string[], destination: string): Promise<boolean> => {
    setActionError(null);
    const result = await adminFilesApi.move(paths, destination);
    if (!result.ok) {
      toast.push({ title: "Move failed", description: result.error.message, tone: "error" });
      return false;
    }
    setSelected(new Set());
    toast.push(moveResultToast(result.data.moved, result.data.failures));
    directory.reload();
    return true;
  };

  const askMove = (paths: string[]) => {
    if (paths.length === 0) return;
    setMovePaths(paths);
    setMoveOpen(true);
  };

  const moveSelectedToParent = async () => {
    if (selectedVisible.length === 0) return;
    setMovingToParent(true);
    await performMove(
      selectedVisible.map((entry) => entry.path),
      parentPath,
    );
    setMovingToParent(false);
  };

  /**
   * Drop-target handlers shared by every internal-move surface: a folder row, a
   * breadcrumb, and "Up one folder".
   *
   * A destination the move would refuse must not light up or take the pointer —
   * the drop was already refused, but silently, so the row highlighted, accepted
   * the cursor, and then nothing happened. The payload comes from `dragPaths`,
   * since `dataTransfer.getData` stays empty until the drop.
   */
  function dropTargetHandlers(destination: string) {
    return {
      onDragEnter: (event: DragEvent) => {
        if (!event.dataTransfer.types.includes(ADMIN_FILES_DRAG_TYPE)) return;
        if (isBlockedDragDestination(destination, dragPaths)) return;
        event.preventDefault();
        setDragOverTargetPath(destination);
      },
      onDragOver: (event: DragEvent) => {
        if (!event.dataTransfer.types.includes(ADMIN_FILES_DRAG_TYPE)) return;
        if (isBlockedDragDestination(destination, dragPaths)) return;
        event.preventDefault();
      },
      onDragLeave: () => setDragOverTargetPath((current) => (current === destination ? null : current)),
      onDrop: (event: DragEvent) => {
        if (!event.dataTransfer.types.includes(ADMIN_FILES_DRAG_TYPE)) return;
        event.preventDefault();
        event.stopPropagation(); // claimed here so the table's own (desktop-upload) onDrop does not also fire
        setDragOverTargetPath(null);
        const paths = parseDragPayload(event.dataTransfer.getData(ADMIN_FILES_DRAG_TYPE));
        if (paths.length > 0 && !isBlockedDestination(destination, paths)) void performMove(paths, destination);
      },
    };
  }

  const onRowDragStart = (event: DragEvent, entryPath: string) => {
    // Read the selection back through the rows on screen, as every other action
    // here does: `selected` survives the reload after an upload, so a retired
    // path could otherwise be dragged and come back as a `not_found` failure.
    const paths = dragSourcePaths(new Set(selectedVisible.map((entry) => entry.path)), entryPath);
    event.dataTransfer.effectAllowed = "move";
    event.dataTransfer.setData(ADMIN_FILES_DRAG_TYPE, JSON.stringify(paths));
    setDragPaths(paths);
  };
  const onRowDragEnd = () => {
    setDragPaths([]);
    setDragOverTargetPath(null);
  };

  if (me.loading && !me.data) {
    return (
      <PageContainer>
        <Skeleton className="h-8 w-40" />
      </PageContainer>
    );
  }

  if (!isAdmin) {
    return (
      <PageContainer>
        <h1 className="prose-display text-2xl">Files</h1>
        <p className="mt-2 text-sm text-paper-400">This page is only available to administrators.</p>
      </PageContainer>
    );
  }

  const uploadPercent = upload && upload.total > 0 ? Math.min(100, Math.round((upload.loaded / upload.total) * 100)) : 0;

  return (
    <PageContainer>
      <div className="mx-auto w-full max-w-5xl py-6 sm:py-8">
        <div className="flex flex-col gap-4 sm:flex-row sm:items-end sm:justify-between">
          <div>
            <h1 className="prose-display text-2xl text-paper-100">Files</h1>
            <p className="mt-1 max-w-2xl text-sm text-paper-400">
              Temporary owner-admin file sharing. Files live on Vesper&apos;s persistent Fly volume and are not part of the game data model.
            </p>
          </div>
          <div className="flex flex-wrap gap-2">
            <Button onClick={() => setNewFolderOpen(true)}>New folder</Button>
            <Button variant="primary" onClick={() => inputRef.current?.click()} disabled={uploadBatchActive}>
              Upload files
            </Button>
            <input
              ref={inputRef}
              className="sr-only"
              type="file"
              multiple
              onChange={(event) => onPickFiles(event.currentTarget.files)}
            />
          </div>
        </div>

        <div className="mt-6 flex min-h-9 flex-wrap items-center gap-1 rounded-md border border-ink-600 bg-ink-800 px-2 py-1 text-sm">
          <button
            type="button"
            className={cx(
              "rounded px-2 py-1 text-paper-300 transition-colors hover:bg-ink-700 hover:text-paper-100",
              dragOverTargetPath === "" && "bg-accent-500/10",
            )}
            onClick={() => navigate("")}
            {...dropTargetHandlers("")}
          >
            Files
          </button>
          {breadcrumbs.map((crumb) => (
            <span key={crumb.path} className="flex items-center gap-1">
              <span className="text-paper-600">/</span>
              <button
                type="button"
                className={cx(
                  "max-w-48 truncate rounded px-2 py-1 text-paper-300 transition-colors hover:bg-ink-700 hover:text-paper-100",
                  dragOverTargetPath === crumb.path && "bg-accent-500/10",
                )}
                onClick={() => navigate(crumb.path)}
                {...dropTargetHandlers(crumb.path)}
              >
                {crumb.name}
              </button>
            </span>
          ))}
        </div>

        {pathValue ? (
          <div className="mt-2">
            <Button
              size="sm"
              variant="quiet"
              onClick={() => navigate(parentPath)}
              className={dragOverTargetPath === parentPath ? "bg-accent-500/10" : undefined}
              {...dropTargetHandlers(parentPath)}
            >
              ← Up one folder
            </Button>
          </div>
        ) : null}

        {upload ? (
          <div className="mt-4 rounded-md border border-ink-600 bg-ink-800 p-3 text-sm text-paper-300" aria-live="polite">
            <div className="flex items-center justify-between gap-3">
              <span className="min-w-0 truncate">{batchUploadLabel(upload.fileIndex, upload.fileCount, upload.fileName)}</span>
              <span className="shrink-0 tabular-nums">{uploadPercent}%</span>
            </div>
            <div className="mt-2 h-1.5 overflow-hidden rounded-full bg-ink-600">
              <div className="h-full bg-accent-500 transition-[width]" style={{ width: `${uploadPercent}%` }} />
            </div>
          </div>
        ) : null}

        {visibleError ? (
          <div className="mt-4 rounded-md border border-danger-500/40 bg-danger-500/10 px-3 py-2 text-sm text-danger-300" role="alert">
            {visibleError}
          </div>
        ) : null}

        {selectedVisible.length > 0 ? (
          <div className="mt-4 flex flex-wrap items-center gap-3 rounded-md border border-ink-600 bg-ink-800 px-3 py-2">
            <span className="text-xs tabular-nums text-paper-500">{selectedVisible.length} selected</span>
            <Button
              size="sm"
              variant="danger"
              busy={previewPaths !== null}
              onClick={() => void askDelete(selectedVisible.map((entry) => entry.path))}
            >
              Delete selected
            </Button>
            <Button size="sm" onClick={() => askMove(selectedVisible.map((entry) => entry.path))}>
              Move to…
            </Button>
            {pathValue ? (
              <Button size="sm" variant="quiet" busy={movingToParent} onClick={() => void moveSelectedToParent()}>
                Move to parent
              </Button>
            ) : null}
          </div>
        ) : null}

        <div
          className={cx(
            "mt-4 overflow-hidden rounded-card border transition-colors",
            showDropOverlay ? "border-dashed border-accent-500 bg-accent-500/5" : "border-ink-600 bg-ink-800",
          )}
          onDragEnter={onTableDragEnter}
          onDragOver={onTableDragOver}
          onDragLeave={onTableDragLeave}
          onDrop={onTableDrop}
        >
          <div className="hidden grid-cols-[auto_minmax(0,1fr)_8rem_12rem_auto] items-center gap-3 border-b border-ink-600 px-4 py-2 text-xs font-medium uppercase tracking-wide text-paper-500 sm:grid">
            <label className="touch-target flex items-center p-1">
              <input
                type="checkbox"
                checked={allSelected}
                ref={(el) => {
                  if (el) el.indeterminate = partialSelected;
                }}
                onChange={toggleAllRows}
                disabled={entries.length === 0}
                className="accent-accent-500"
                aria-label="Select every row shown"
              />
            </label>
            <span>Name</span>
            <span>Size</span>
            <span>Modified</span>
            <span className="text-right">Actions</span>
          </div>

          {directory.loading ? (
            <div className="p-4">
              <Skeleton className="h-10 w-full" />
            </div>
          ) : entries.length === 0 ? (
            <div className="px-4 py-10 text-center text-sm text-paper-500">This folder is empty.</div>
          ) : (
            entries.map((entry) => {
              const isSelected = selected.has(entry.path);
              const isFolder = entry.kind === "folder";
              const mediaKind = previewKindForEntry(entry);
              const isDropTarget = isFolder && dragOverTargetPath === entry.path;
              const rowBusy = previewPaths?.includes(entry.path) ?? false;
              return (
                <div
                  key={entry.path}
                  draggable
                  onDragStart={(event) => onRowDragStart(event, entry.path)}
                  onDragEnd={onRowDragEnd}
                  {...(isFolder ? dropTargetHandlers(entry.path) : {})}
                  className={cx(
                    "grid grid-cols-[auto_minmax(0,1fr)_auto] items-center gap-3 border-b border-ink-700 px-4 py-3 transition-colors last:border-b-0 sm:grid-cols-[auto_minmax(0,1fr)_8rem_12rem_auto]",
                    isDropTarget && "bg-accent-500/10",
                  )}
                >
                  {/* The tick box is a sibling of the name control, never nested
                      inside it: the folder name is a <button> and the file name
                      is an <a>, and an <input> inside either is invalid markup
                      that would fire the wrong action on click. */}
                  <label className="touch-target flex shrink-0 cursor-pointer items-center p-1">
                    <input
                      type="checkbox"
                      checked={isSelected}
                      onChange={() => toggleRow(entry.path)}
                      className="accent-accent-500"
                      aria-label={`Select ${entry.name}`}
                    />
                  </label>
                  <div className="min-w-0">
                    {isFolder ? (
                      <button
                        type="button"
                        className="max-w-full truncate text-left text-sm font-medium text-paper-100 hover:text-accent-300"
                        onClick={() => navigate(entry.path)}
                      >
                        {entry.name}/
                      </button>
                    ) : mediaKind ? (
                      <button
                        type="button"
                        className="max-w-full truncate text-left text-sm font-medium text-paper-100 hover:text-accent-300"
                        onClick={() => setOpenPreview({ path: entry.path, name: entry.name, media: mediaKind })}
                      >
                        {entry.name}
                      </button>
                    ) : (
                      <a
                        className="block truncate text-sm font-medium text-paper-100 hover:text-accent-300"
                        href={adminFilesApi.downloadUrl(entry.path)}
                        draggable={false}
                      >
                        {entry.name}
                      </a>
                    )}
                    <div className="mt-1 text-xs text-paper-500 sm:hidden">
                      {formatBytes(entry.size)} · {formatDate(entry.modifiedAt)}
                    </div>
                  </div>
                  <div className="hidden text-xs text-paper-400 sm:block">{formatBytes(entry.size)}</div>
                  <div className="hidden text-xs text-paper-400 sm:block">{formatDate(entry.modifiedAt)}</div>
                  <div className="flex items-center justify-end gap-1">
                    {entry.kind === "file" ? (
                      <a
                        className="touch-target inline-flex h-7 items-center rounded-md px-2.5 text-xs text-paper-400 transition-colors hover:bg-ink-700 hover:text-paper-100"
                        href={adminFilesApi.downloadUrl(entry.path)}
                        draggable={false}
                      >
                        Download
                      </a>
                    ) : null}
                    <Button size="sm" variant="quiet" onClick={() => setRenameTarget(entry)}>
                      Rename
                    </Button>
                    <Button size="sm" variant="danger" busy={rowBusy} onClick={() => void askDelete([entry.path])}>
                      Delete
                    </Button>
                  </div>
                </div>
              );
            })
          )}
        </div>

        {openPreview ? (
          <ImageLightbox
            imageId={null}
            open
            viewKey={openPreview.path}
            src={adminFilesApi.previewUrl(openPreview.path)}
            media={openPreview.media}
            alt={openPreview.name}
            caption={openPreview.name}
            onClose={() => setOpenPreview(null)}
          />
        ) : null}

        {newFolderOpen ? <NewFolderDialog onClose={() => setNewFolderOpen(false)} onCreate={createFolder} /> : null}

        {renameTarget ? (
          <RenameEntryDialog
            entry={renameTarget}
            onClose={() => setRenameTarget(null)}
            onRename={(name) => renameEntry(renameTarget, name)}
          />
        ) : null}

        {moveOpen ? (
          <MoveToDialog sourcePaths={movePaths} onClose={() => setMoveOpen(false)} onMove={(destination) => performMove(movePaths, destination)} />
        ) : null}

        {conflict ? (
          <UploadConflictDialog
            relativePath={conflict.relativePath}
            onSkip={() => answerConflict("skip")}
            onReplace={() => answerConflict("replace")}
            onReplaceAll={() => answerConflict("replaceAll")}
          />
        ) : null}

        <DeleteFilesDialog
          preview={pendingDelete?.preview ?? null}
          onClose={() => setPendingDelete(null)}
          onConfirm={() => void confirmDelete()}
          busy={deleting}
        />
      </div>
    </PageContainer>
  );
}
