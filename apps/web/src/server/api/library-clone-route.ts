import { CHARACTER_SCHEDULE_MAX_ROWS } from "@/contracts";
import type { ShareableKind } from "@/server/library-kinds";
import { cloneToLibrary } from "./clone";
import { storageQuotaRejection } from "./limits";
import { jsonError, jsonOk, withUser } from "./respond";

/**
 * Copy-on-use only. The source read is owner-or-public; the newly written
 * copy always belongs to the authenticated caller. Never use this as a gate
 * for mutating a source row. See docs/auth/sharing.md.
 */
export function libraryCloneHandler(kind: ShareableKind) {
  const label = kind === "social_card" ? "social card" : kind;
  return withUser<{ id: string }>(async (user, req, ctx) => {
    const { id } = await ctx.params;
    const overQuota = await storageQuotaRejection(user, req);
    if (overQuota) return overQuota;

    const result = await cloneToLibrary(kind, id, user.id);
    if (!result.ok) {
      if (kind === "character" && result.code === "schedule_too_complex") {
        return jsonError(
          "schedule_too_complex",
          `character cannot be copied until its authored schedule is reduced to ${CHARACTER_SCHEDULE_MAX_ROWS} distinct rows or fewer`,
          409,
        );
      }
      return jsonError("not_found", `${label} not found`, 404);
    }
    return jsonOk({ id: result.id }, 201);
  }, { limit: "clone" });
}
