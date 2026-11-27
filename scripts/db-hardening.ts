import type { Pool } from "pg";

const CANONICAL_IMAGE_STEM = `'images/' || "owner_id" || '/' || "id"`;
const CANONICAL_IMAGE_PATH = `
  "path" = ${CANONICAL_IMAGE_STEM} || '.webp'
  OR (
    "kind" = 'generator_output'
    AND "owner_id" NOT IN ('', '.', '..')
    AND "id" NOT IN ('', '.', '..')
    AND translate("owner_id", '/' || chr(92), '') = "owner_id"
    AND translate("id", '/' || chr(92), '') = "id"
    AND "path" IN (${CANONICAL_IMAGE_STEM} || '.png', ${CANONICAL_IMAGE_STEM} || '.jpeg')
  )`;

/**
 * Post-migration database invariants that protect data consumed outside SQL.
 * Kept idempotent because `db:migrate` runs on every environment promotion.
 */
export const IMAGE_PATH_CONTAINMENT_SQL = `
DO $$
BEGIN
  -- Serialize installation with other promotions and image writes.
  LOCK TABLE "images" IN SHARE ROW EXCLUSIVE MODE;
  IF NOT EXISTS (
    SELECT 1
    FROM pg_constraint
    WHERE conname = 'images_path_canonical_by_kind'
      AND conrelid = 'images'::regclass
  ) THEN
    UPDATE "images"
    SET "path" = ${CANONICAL_IMAGE_STEM} || '.webp'
    WHERE (${CANONICAL_IMAGE_PATH}) IS NOT TRUE;

    -- Replace the legacy WebP-only check atomically. Fresh databases have no legacy check.
    ALTER TABLE "images"
      DROP CONSTRAINT IF EXISTS "images_path_canonical",
      ADD CONSTRAINT "images_path_canonical_by_kind" CHECK (${CANONICAL_IMAGE_PATH});
  END IF;
END
$$;
`;

/**
 * Repair legacy/corrupted rows before installing the immutable canonical-path
 * constraint. A repaired row whose old file was elsewhere safely degrades to a
 * missing canonical file; image_sweep marks it failed without touching the old
 * path.
 */
export async function applyDatabaseHardening(pool: Pick<Pool, "query">): Promise<void> {
  await pool.query(IMAGE_PATH_CONTAINMENT_SQL);
}
