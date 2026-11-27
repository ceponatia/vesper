import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { newId } from "@/lib/ids";
import { db, images } from "../db";
import { endTestPool, probeIntegrationDb, purgeOwnerRows, seedTestUser } from "@/server/test-support";
import { imageRelativePath } from "./paths";

// Connectivity and seeding are deliberately SEPARATE steps: fusing them (as this
// suite once did) reported a failed user insert as "database unreachable" and
// skipped the whole containment matrix.
const ready = await probeIntegrationDb("image-path-containment.int.test", "images");

let ownerId = "";

function isImagePathViolation(error: unknown): boolean {
  let current: unknown = error;
  for (let depth = 0; depth < 6 && current !== null && typeof current === "object"; depth += 1) {
    const { code, constraint, cause } = current as { code?: unknown; constraint?: unknown; cause?: unknown };
    if (code === "23514" && constraint === "images_path_canonical_by_kind") return true;
    current = cause;
  }
  return false;
}

beforeAll(async () => {
  if (!ready) return;
  ownerId = (await seedTestUser("image-path-constraint")).id;
});

afterAll(async () => {
  await purgeOwnerRows([ownerId]);
  await endTestPool();
});

// Build rows directly so these tests can provide a native format or a path
// that deliberately violates the database check.
describe.skipIf(!ready)("images.path database containment", () => {
  it.each([
    { kind: "entity", format: "webp" },
    { kind: "generator_output", format: "webp" },
    { kind: "generator_output", format: "png" },
    { kind: "generator_output", format: "jpeg" },
  ] as const)("accepts the exact canonical $format path for $kind", async ({ kind, format }) => {
    const id = newId();
    const [row] = await db()
      .insert(images)
      .values({
        id,
        ownerId,
        kind,
        path: imageRelativePath(ownerId, id, format),
      })
      .returning({ path: images.path });

    expect(row?.path).toBe(`images/${ownerId}/${id}.${format}`);
  });

  it.each(["../outside.webp", "/tmp/outside.webp", "images/someone-else/wrong.webp"])(
    "rejects noncanonical path %s",
    async (storedPath) => {
      const id = newId();
      await expect(db().insert(images).values({ id, ownerId, kind: "entity", path: storedPath }))
        .rejects.toSatisfy(isImagePathViolation);
    },
  );

  it.each([
    { kind: "entity", format: "png" },
    { kind: "lab_output", format: "jpeg" },
  ] as const)("rejects a canonical $format path for $kind", async ({ kind, format }) => {
    const id = newId();
    await expect(db().insert(images).values({ id, ownerId, kind, path: imageRelativePath(ownerId, id, format) }))
      .rejects.toSatisfy(isImagePathViolation);
  });

  it.each([
    {
      scenario: "another owner's directory",
      pathFor: (_owner: string, id: string) => `images/someone-else/${id}.png`,
    },
    {
      scenario: "another image's filename",
      pathFor: (owner: string) => `images/${owner}/wrong.jpeg`,
    },
    {
      scenario: "an unsupported suffix",
      pathFor: (owner: string, id: string) => `images/${owner}/${id}.gif`,
    },
    {
      scenario: "a slash in the image ID",
      id: "../escaped",
      pathFor: (owner: string, id: string) => `images/${owner}/${id}.png`,
    },
  ])("rejects a generator output path with $scenario", (row) => {
    const id = row.id ?? newId();
    const path = row.pathFor(ownerId, id);
    return expect(db().insert(images).values({ id, ownerId, kind: "generator_output", path }))
      .rejects.toSatisfy(isImagePathViolation);
  });
});
