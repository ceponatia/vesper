import { z } from "zod";
import { libraryScopeSchema } from "@/contracts/library-access";
import { parseOr } from "@/lib/parse";
import type { EntityConfig, LibraryEntity } from "./entity-library-config";

export type ViewMode = "grid" | "list";

const VIEW_STORAGE_PREFIX = "vesper:library-view:";

export function readStoredView(entity: LibraryEntity): ViewMode {
  if (typeof window === "undefined") return "grid";
  return window.localStorage.getItem(VIEW_STORAGE_PREFIX + entity) === "list" ? "list" : "grid";
}

// --- stored toolbar state ----------------------------------------------------
// The whole toolbar (bucket, scope, sort, search, tags, facets) persists per
// entity in sessionStorage, so opening an editor and coming back — via its
// back link, the nav, or browser back — restores the view the user left.

const STATE_STORAGE_PREFIX = "vesper:library-state:";

const storedLibraryStateSchema = z.object({
  bucket: z.string().optional(),
  scope: libraryScopeSchema.optional(),
  sort: z.enum(["updated", "name"]).optional(),
  query: z.string().optional(),
  tagSel: z.array(z.string()).optional(),
  facetSel: z.record(z.string(), z.string()).optional(),
});
type StoredLibraryState = z.infer<typeof storedLibraryStateSchema>;

/**
 * Read during the lazy state initializers. Client-side navigations mount fresh
 * (no hydration), so the restored view paints immediately; a hard refresh with
 * stored non-default state re-renders client-side — the same accepted tradeoff
 * as readStoredView above.
 */
export function readStoredLibraryState(entity: LibraryEntity, config: EntityConfig): StoredLibraryState {
  if (typeof window === "undefined") return {};
  const state = parseOr(storedLibraryStateSchema, window.sessionStorage.getItem(STATE_STORAGE_PREFIX + entity), {});
  // Drop values the current vocabulary can't render — a stale facet or bucket
  // would silently filter the grid to empty with no visible chip to clear.
  const bucketValid =
    state.bucket === "all"
      ? config.buckets !== undefined && !config.buckets.defaultId
      : config.buckets?.options.some((o) => o.id === state.bucket);
  if (state.bucket !== undefined && !bucketValid) delete state.bucket;
  if (state.facetSel) {
    const defs = config.facets ?? [];
    state.facetSel = Object.fromEntries(
      Object.entries(state.facetSel).filter(([defId, optionId]) =>
        defs.some((def) => def.id === defId && def.options.some((o) => o.id === optionId)),
      ),
    );
  }
  return state;
}

export function writeStoredView(entity: LibraryEntity, mode: ViewMode): void {
  window.localStorage.setItem(VIEW_STORAGE_PREFIX + entity, mode);
}

export function writeStoredLibraryState(entity: LibraryEntity, state: StoredLibraryState): void {
  try {
    window.sessionStorage.setItem(STATE_STORAGE_PREFIX + entity, JSON.stringify(state));
  } catch {
    // private mode / quota — this visit just doesn't restore.
  }
}
