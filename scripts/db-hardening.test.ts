import { describe, expect, it, vi } from "vitest";
import { applyDatabaseHardening, IMAGE_PATH_CONTAINMENT_SQL } from "./db-hardening";

describe("database hardening", () => {
  it("repairs image paths before installing the canonical check constraint", async () => {
    const query = vi.fn(async () => ({ rows: [] }));

    await applyDatabaseHardening({ query } as never);

    expect(query).toHaveBeenCalledOnce();
    expect(IMAGE_PATH_CONTAINMENT_SQL).toContain(
      `SET "path" = 'images/' || "owner_id" || '/' || "id" || '.webp'`,
    );
    expect(IMAGE_PATH_CONTAINMENT_SQL).toContain(`DROP CONSTRAINT IF EXISTS "images_path_canonical"`);
    expect(IMAGE_PATH_CONTAINMENT_SQL).toContain(`ADD CONSTRAINT "images_path_canonical_by_kind"`);
    const check = IMAGE_PATH_CONTAINMENT_SQL.match(/\bCHECK \(([\s\S]+)\);/)?.[1];
    expect(check).toContain(`"path" = 'images/' || "owner_id" || '/' || "id" || '.webp'`);
    expect(check).toContain(`"kind" = 'generator_output'`);
    expect(IMAGE_PATH_CONTAINMENT_SQL).toContain(`WHERE (${check}) IS NOT TRUE`);
    expect(IMAGE_PATH_CONTAINMENT_SQL.indexOf("UPDATE \"images\"")).toBeLessThan(
      IMAGE_PATH_CONTAINMENT_SQL.indexOf("ADD CONSTRAINT"),
    );
  });
});
