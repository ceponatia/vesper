"use client";

import { useRef, useState, type DragEvent } from "react";
import { adminFilesApi } from "@/lib/client/api";
import { ADMIN_FILES_DRAG_TYPE, joinPath, parentPathFor } from "./files-page-selection";
import { buildUploadPlan, type FileSystemEntryLike, type UploadPlan } from "./files-page-upload-plan";

interface UploadState {
  fileName: string;
  fileIndex: number;
  fileCount: number;
  loaded: number;
  total: number;
}

type ConflictChoice = "replace" | "skip" | "replaceAll";

interface PendingConflict {
  /** The colliding file's path relative to the drop/pick root (its name alone for a flat pick). */
  relativePath: string;
  resolve: (choice: ConflictChoice) => void;
}

/** One owner for the picker/drop batch, progress, and the conflict promise. Internal moves stay on the page. */
export function useFilesPageUpload({ pathValue, setActionError, reloadDirectory }: {
  pathValue: string;
  setActionError: (message: string | null) => void;
  reloadDirectory: () => void;
}) {
  const inputRef = useRef<HTMLInputElement>(null);
  const [conflict, setConflict] = useState<PendingConflict | null>(null);
  const [upload, setUpload] = useState<UploadState | null>(null);
  // True for the whole lifetime of one upload batch — from the moment a
  // drop/pick is accepted, not from when `upload` first becomes non-null. A
  // dropped tree's plan is still being built, and any folders in it still
  // being created, before the first file's progress tick; a second batch
  // starting in that window would run a second `runUploadPlan` against this
  // same `upload`/`conflict` state and corrupt both.
  const [uploadBatchActive, setUploadBatchActive] = useState(false);
  // Desktop-drop overlay: an enter/leave depth counter so crossing a child
  // element's own boundary (every row is one) cannot flicker the overlay off
  // mid-drag — only reaching zero nested "entered" elements means "left".
  const dragDepthRef = useRef(0);
  const [showDropOverlay, setShowDropOverlay] = useState(false);

  // --- Upload: OS picker and desktop drag-and-drop ---------------------------

  const uploadOne = (path: string, file: File, overwrite: boolean, fileIndex: number, fileCount: number) =>
    adminFilesApi.upload({
      path,
      file,
      overwrite,
      onProgress: ({ loaded, total }) => setUpload({ fileName: file.name, fileIndex, fileCount, loaded, total }),
    });

  const askConflict = (relativePath: string): Promise<ConflictChoice> =>
    new Promise((resolve) => setConflict({ relativePath, resolve }));

  /**
   * Runs one upload batch — a flat OS-picker selection or a full dropped-tree
   * plan, uniformly. Folders are created parent-first, then files upload in
   * order; a same-name collision pauses the batch for the conflict dialog
   * rather than a blocking native dialog, and "Replace all" answers every
   * later collision in this same batch without asking again.
   *
   * Callers claim the batch's whole lifetime with `beginUploadBatch()` first
   * (see there) — this function alone does not guard against a second
   * concurrent call, and two runs sharing this `upload`/`conflict` state
   * would corrupt each other.
   */
  const runUploadPlan = async (plan: UploadPlan) => {
    setActionError(null);
    let replaceAll = false;
    try {
      for (const folderRelPath of plan.folders) {
        const parent = joinPath(pathValue, parentPathFor(folderRelPath));
        const name = folderRelPath.split("/").pop() ?? folderRelPath;
        const result = await adminFilesApi.createFolder(parent, name);
        if (!result.ok) {
          // An existing destination folder is fine (owner ruling); any other
          // failure stops the batch rather than uploading into a tree that
          // never fully materialized.
          if (result.error.code !== "already_exists") {
            setActionError(`${folderRelPath}: ${result.error.message}`);
            return;
          }
          // `already_exists` answers the same whether the collision already
          // there is a folder (fine — the tree already has this branch) or a
          // file: an empty dropped folder would then silently never exist,
          // and a non-empty one would fail later on some child with a
          // confusing "not a directory" message. Confirm which one it
          // actually is before treating this as the idempotent success the
          // owner ruling intends.
          const listing = await adminFilesApi.list(parent);
          if (!listing.ok) {
            setActionError(`${folderRelPath}: ${listing.error.message}`);
            return;
          }
          const existing = listing.data.entries.find((entry) => entry.name === name);
          if (existing === undefined || existing.kind !== "folder") {
            setActionError(`${folderRelPath}: "${name}" already exists as a file, not a folder`);
            return;
          }
        }
      }

      for (let index = 0; index < plan.files.length; index += 1) {
        const item = plan.files[index];
        if (item === undefined) continue;
        const { relativePath, file } = item;
        const destPath = joinPath(pathValue, parentPathFor(relativePath));
        const fileIndex = index + 1;
        setUpload({ fileName: file.name, fileIndex, fileCount: plan.files.length, loaded: 0, total: file.size });

        let result = await uploadOne(destPath, file, false, fileIndex, plan.files.length);
        if (!result.ok && result.error.status === 409 && result.error.code === "already_exists") {
          const choice = replaceAll ? "replace" : await askConflict(relativePath);
          if (choice === "replaceAll") replaceAll = true;
          if (choice === "skip") continue;
          result = await uploadOne(destPath, file, true, fileIndex, plan.files.length);
        }
        if (!result.ok) {
          setActionError(`${relativePath}: ${result.error.message}`);
          break; // stop the batch; earlier successes stay visible after the reload below
        }
      }
    } finally {
      setUpload(null);
      reloadDirectory();
    }
  };

  /**
   * Claims the whole lifetime of one upload batch, refusing a second
   * drop/pick until this one finishes — not just while `upload` is
   * non-null (see `uploadBatchActive`). Without this, a second drop starts
   * a second `runUploadPlan` against the same `upload`/`conflict` state:
   * the later `askConflict` overwrites the earlier resolver, and the first
   * batch's promise never settles, so that upload hangs forever.
   */
  const beginUploadBatch = (): boolean => {
    if (uploadBatchActive) {
      setActionError("An upload is already in progress. Wait for it to finish before starting another.");
      return false;
    }
    setUploadBatchActive(true);
    return true;
  };

  const onPickFiles = (files: FileList | null) => {
    if (!files || files.length === 0) return;
    if (!beginUploadBatch()) return;
    const plan: UploadPlan = { folders: [], files: Array.from(files).map((file) => ({ relativePath: file.name, file })) };
    void runUploadPlan(plan).finally(() => {
      setUploadBatchActive(false);
      if (inputRef.current) inputRef.current.value = "";
    });
  };

  /** `webkitGetAsEntry()` per dropped item, cast to the walk's minimal structural interface. */
  function collectDropEntries(dataTransfer: DataTransfer): FileSystemEntryLike[] {
    const collected: FileSystemEntryLike[] = [];
    for (const item of Array.from(dataTransfer.items)) {
      if (item.kind !== "file") continue;
      const entry = typeof item.webkitGetAsEntry === "function" ? item.webkitGetAsEntry() : null;
      if (entry) collected.push(entry as unknown as FileSystemEntryLike);
    }
    return collected;
  }

  const handleExternalDrop = async (dataTransfer: DataTransfer) => {
    if (!beginUploadBatch()) return;
    try {
      let plan: UploadPlan;
      try {
        const dropped = collectDropEntries(dataTransfer);
        plan =
          dropped.length > 0
            ? await buildUploadPlan(dropped)
            : { folders: [], files: Array.from(dataTransfer.files).map((file) => ({ relativePath: file.name, file })) };
      } catch {
        // The browser refused to enumerate the drop — a folder it cannot read, or
        // a file moved between dragstart and read. Without this the rejection was
        // swallowed by the `void` at the call site and the drop did nothing at
        // all, with no banner and no toast to explain it.
        setActionError("That drop could not be read. Try the Upload files button instead.");
        return;
      }
      if (plan.files.length === 0 && plan.folders.length === 0) return;
      await runUploadPlan(plan);
    } finally {
      setUploadBatchActive(false);
    }
  };

  const onTableDragEnter = (event: DragEvent<HTMLDivElement>) => {
    if (event.dataTransfer.types.includes(ADMIN_FILES_DRAG_TYPE)) return; // an internal drag; a row/breadcrumb handles it
    event.preventDefault();
    dragDepthRef.current += 1;
    setShowDropOverlay(true);
  };
  const onTableDragOver = (event: DragEvent<HTMLDivElement>) => {
    if (event.dataTransfer.types.includes(ADMIN_FILES_DRAG_TYPE)) return;
    event.preventDefault(); // required for the drop below to fire at all
  };
  const onTableDragLeave = (event: DragEvent<HTMLDivElement>) => {
    if (event.dataTransfer.types.includes(ADMIN_FILES_DRAG_TYPE)) return;
    dragDepthRef.current = Math.max(0, dragDepthRef.current - 1);
    if (dragDepthRef.current === 0) setShowDropOverlay(false);
  };
  const onTableDrop = (event: DragEvent<HTMLDivElement>) => {
    if (event.dataTransfer.types.includes(ADMIN_FILES_DRAG_TYPE)) return; // an internal drag with nowhere valid to land here: no-op
    event.preventDefault();
    dragDepthRef.current = 0;
    setShowDropOverlay(false);
    void handleExternalDrop(event.dataTransfer);
  };

  const answerConflict = (choice: ConflictChoice) => {
    conflict?.resolve(choice);
    setConflict(null);
  };

  return {
    inputRef, upload, uploadBatchActive, conflict, answerConflict, showDropOverlay,
    onPickFiles, onTableDragEnter, onTableDragOver, onTableDragLeave, onTableDrop,
  };
}
