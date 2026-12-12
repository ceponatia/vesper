import { and, eq, isNull } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { resetRateLimits } from "@/server/api";
import { db, images, items, jobs } from "@/server/db";
import { saveOwnedImageBuffer } from "@/server/images";
import {
  apiRequest, bindAuthUser, canonicalImageRow, endTestPool, expectApiError, expectJson,
  probeIntegrationDb, purgeOwnerRows, routeCtx, seedTestUser, testPngBuffer, testPngDataUrl,
  withAuthUser, withTempDataRoot, type TempDataRoot,
} from "@/server/test-support";
import { GET as readFile } from "./images/[id]/file/route";
import { GET as readItem, DELETE as deleteItem } from "./items/[id]/route";
import { POST as cloneItem } from "./items/[id]/clone/route";
import { GET as readStudio, POST as generate } from "./items/[id]/image/route";
import { DELETE as removeReference, PATCH as publishReference, POST as uploadReference } from "./items/[id]/image/reference/route";

const auth = vi.hoisted(() => ({ user: { id: "", email: "", name: "Reference editor", role: "admin" as const } }));
vi.mock("@/server/auth", async () => (await import("@/server/test-support")).routeAuthModule(auth));

const ready = await probeIntegrationDb("Item reference routes", "items");
let root: TempDataRoot | undefined;
let ownerId = "";
let other: { id: string; email: string } | undefined;

beforeAll(async () => {
  if (!ready) return;
  root = await withTempDataRoot("vesper-item-reference");
  const owner = await seedTestUser("item-reference-author", { role: "admin" });
  bindAuthUser(auth, owner);
  ownerId = owner.id;
  other = await seedTestUser("item-reference-viewer");
});

afterAll(async () => {
  if (ownerId && other) await purgeOwnerRows([ownerId, other.id]);
  await root?.cleanup();
  await endTestPool();
});

function studio(id: string) {
  const path = `/api/items/${id}/image`;
  const refPath = `${path}/reference`;
  const ctx = routeCtx({ id });
  return {
    get: () => readStudio(apiRequest(path), ctx),
    upload: (expectedImageId: string | null, dataUrl: string) =>
      uploadReference(apiRequest(refPath, { method: "POST", body: { expectedImageId, dataUrl } }), ctx),
    remove: (imageId: string) =>
      removeReference(apiRequest(`${refPath}?imageId=${encodeURIComponent(imageId)}`, { method: "DELETE" }), ctx),
    publish: (expectedReferenceImageId: string, expectedItemImageId: string | null) =>
      publishReference(apiRequest(refPath, { method: "PATCH", body: { expectedReferenceImageId, expectedItemImageId } }), ctx),
    generate: (expectedReferenceImageId: string | null) =>
      generate(apiRequest(path, { method: "POST", body: { expectedReferenceImageId } }), ctx),
  };
}

function file(imageId: string) {
  return readFile(apiRequest(`/api/images/${imageId}/file`), routeCtx({ id: imageId }));
}

async function createItem(kind: "clothing" | "object" | "container", visibility: "private" | "public" = "private") {
  const [item] = await db().insert(items).values({ ownerId, kind, visibility, name: `Reference ${kind}` }).returning();
  if (!item) throw new Error("Item did not insert");
  return item;
}

function referenceRows(itemId: string) {
  return db().select({ id: images.id }).from(images).where(and(
    eq(images.ownerId, ownerId), eq(images.kind, "item_reference"), isNull(images.entityKind), eq(images.entityId, itemId),
  ));
}

describe.runIf(ready)("Item Studio reference photo routes", () => {
  it.each(["clothing", "object", "container"] as const)("saves, previews, replaces and removes one %s reference without starting a job or changing library art", async (kind) => {
    resetRateLimits();
    const item = await createItem(kind);
    const editor = studio(item.id);
    const [generated] = await db().insert(images).values(canonicalImageRow({
      ownerId, kind: "entity" as const, entityKind: "item" as const, entityId: item.id,
    })).returning();
    if (!generated) throw new Error("Library image did not insert");
    expect((await saveOwnedImageBuffer(generated.id, ownerId, await testPngBuffer()))?.status).toBe("ready");
    await db().update(items).set({ imageId: generated.id }).where(eq(items.id, item.id));
    expect(await expectJson(await editor.get(), 200)).toMatchObject({
      image: { id: generated.id }, referenceImageId: null,
    });

    const first = await expectJson<{ referenceImageId: string }>(await editor.upload(null, await testPngDataUrl(48, 64)), 201);
    expect(await expectJson(await editor.get(), 200)).toMatchObject({ image: { id: generated.id }, ...first });
    const preview = await file(first.referenceImageId);
    expect(preview.status).toBe(200);
    expect(preview.headers.get("content-type")).toBe("image/webp");
    expect(preview.headers.get("cache-control")).toBe("private, no-store");
    expect((await preview.arrayBuffer()).byteLength).toBeGreaterThan(0);

    const second = await expectJson<{ referenceImageId: string }>(await editor.upload(first.referenceImageId, await testPngDataUrl(64, 48)), 201);
    expect(second.referenceImageId).not.toBe(first.referenceImageId);
    expect(await referenceRows(item.id)).toEqual([{ id: second.referenceImageId }]);
    expect((await file(first.referenceImageId)).status).toBe(404);
    expect((await file(second.referenceImageId)).status).toBe(200);
    expect(await expectJson(await editor.get(), 200)).toMatchObject({ image: { id: generated.id }, ...second });

    // A second tab that still sees the retired reference cannot mutate or
    // generate with the replacement (or accidentally generate from text).
    await expectApiError(await editor.upload(first.referenceImageId, await testPngDataUrl()), 409, "item_reference_changed");
    await expectApiError(await editor.remove(first.referenceImageId), 409, "item_reference_changed");
    await expectApiError(await editor.generate(first.referenceImageId), 409, "item_reference_changed");
    await expectApiError(await editor.generate(null), 409, "item_reference_changed");
    expect(await referenceRows(item.id)).toEqual([{ id: second.referenceImageId }]);

    expect(await expectJson(await editor.remove(second.referenceImageId), 200)).toEqual({ referenceImageId: null });
    expect(await referenceRows(item.id)).toEqual([]);
    expect((await file(second.referenceImageId)).status).toBe(404);
    expect((await file(generated.id)).status).toBe(200);
    expect(await expectJson(await editor.get(), 200)).toMatchObject({ image: { id: generated.id }, referenceImageId: null });
    const [stored] = await db().select({ imageId: items.imageId }).from(items).where(eq(items.id, item.id));
    expect(stored?.imageId).toBe(generated.id);
    expect(await db().select({ id: jobs.id }).from(jobs).where(eq(jobs.ownerId, ownerId))).toEqual([]);
  });

  it("keeps a public item's source private and excludes sources from its duplicates", async () => {
    resetRateLimits();
    if (!other) throw new Error("Expected second test account");
    const item = await createItem("object", "public");
    const editor = studio(item.id);
    const dataUrl = await testPngDataUrl();
    const source = await expectJson<{ referenceImageId: string }>(await editor.upload(null, dataUrl), 201);
    const duplicate = async () => {
      const result = await expectJson<{ id: string }>(await cloneItem(
        apiRequest(`/api/items/${item.id}/clone`, { method: "POST", body: {} }), routeCtx({ id: item.id }),
      ), 201);
      expect(await expectJson(await studio(result.id).get(), 200)).toMatchObject({ referenceImageId: null });
    };
    await duplicate();
    await withAuthUser(auth, other, async () => {
      expect((await editor.get()).status).toBe(404);
      expect((await editor.upload(null, dataUrl)).status).toBe(404);
      expect((await editor.remove(source.referenceImageId)).status).toBe(404);
      expect((await editor.generate(source.referenceImageId)).status).toBe(404);
      expect((await file(source.referenceImageId)).status).toBe(404);
      await duplicate();
    });
    expect((await file(source.referenceImageId)).status).toBe(200);
    expect(await referenceRows(item.id)).toEqual([{ id: source.referenceImageId }]);
  });

  it("publishes only an explicit, independent copy and applies normal item visibility", async () => {
    resetRateLimits();
    if (!other) throw new Error("Expected second test account");
    const item = await createItem("clothing", "public");
    const editor = studio(item.id);
    const { referenceImageId } = await expectJson<{ referenceImageId: string }>(
      await editor.upload(null, await testPngDataUrl(48, 64)), 201,
    );
    const getItem = () => readItem(apiRequest(`/api/items/${item.id}`), routeCtx({ id: item.id }));
    expect(await expectJson(await getItem(), 200)).toMatchObject({ item: { imageId: null } });
    await withAuthUser(auth, other, async () => {
      expect((await editor.publish(referenceImageId, null)).status).toBe(404);
    });

    const original = await (await file(referenceImageId)).arrayBuffer();
    const { imageId } = await expectJson<{ imageId: string }>(await editor.publish(referenceImageId, null), 201);
    expect(imageId).not.toBe(referenceImageId);
    expect(await expectJson(await getItem(), 200)).toMatchObject({ item: { imageId } });
    expect(await expectJson(await editor.get(), 200)).toMatchObject({
      image: { id: imageId, sourceImageId: null, meta: { source: "item_photo", width: 48, height: 64 } },
      referenceImageId,
    });
    await expectApiError(await editor.publish(referenceImageId, null), 409, "item_image_changed");
    await withAuthUser(auth, other, async () => {
      expect((await file(referenceImageId)).status).toBe(404);
      const display = await file(imageId);
      expect(display.status).toBe(200);
      expect(await display.arrayBuffer()).toEqual(original);
    });

    expect((await editor.remove(referenceImageId)).status).toBe(200);
    expect((await file(referenceImageId)).status).toBe(404);
    expect(await (await file(imageId)).arrayBuffer()).toEqual(original);
    expect(await expectJson(await getItem(), 200)).toMatchObject({ item: { imageId } });
    expect(await db().select({ id: jobs.id }).from(jobs).where(eq(jobs.ownerId, ownerId))).toEqual([]);
  });

  it("allows only one of two simultaneous replacements that saw the same photo", async () => {
    resetRateLimits();
    const item = await createItem("object");
    const editor = studio(item.id);
    const dataUrl = await testPngDataUrl();
    const { referenceImageId } = await expectJson<{ referenceImageId: string }>(await editor.upload(null, dataUrl), 201);
    const attempts = await Promise.all([editor.upload(referenceImageId, dataUrl), editor.upload(referenceImageId, dataUrl)]);
    const installed = attempts.find((response) => response.status === 201);
    const refused = attempts.find((response) => response.status === 409);
    if (!installed || !refused) throw new Error(`Expected one replacement and one conflict, got ${attempts.map(({ status }) => status)}`);
    const current = await expectJson<{ referenceImageId: string }>(installed, 201);
    await expectApiError(refused, 409, "item_reference_changed");
    expect(await referenceRows(item.id)).toEqual([{ id: current.referenceImageId }]);
    expect((await file(referenceImageId)).status).toBe(404);
    expect((await file(current.referenceImageId)).status).toBe(200);
  });

  it("removes the private photo when its item is deleted", async () => {
    resetRateLimits();
    const item = await createItem("container");
    const { referenceImageId } = await expectJson<{ referenceImageId: string }>(
      await studio(item.id).upload(null, await testPngDataUrl()), 201,
    );
    const removed = await deleteItem(apiRequest(`/api/items/${item.id}`, { method: "DELETE" }), routeCtx({ id: item.id }));
    expect(removed.status).toBe(200);
    await vi.waitFor(async () => {
      expect(await referenceRows(item.id)).toEqual([]);
      expect((await file(referenceImageId)).status).toBe(404);
    });
  });

  it("rejects malformed and forged image data without retiring the current photo", async () => {
    resetRateLimits();
    const item = await createItem("object");
    const editor = studio(item.id);
    const source = await expectJson<{ referenceImageId: string }>(await editor.upload(null, await testPngDataUrl()), 201);
    const forged = `data:image/png;base64,${Buffer.from("not a PNG").toString("base64")}`;
    expect((await editor.upload(source.referenceImageId, forged)).status).toBe(400);
    expect((await editor.upload(source.referenceImageId, "https://example.test/not-an-upload.png")).status).toBe(400);
    expect(await referenceRows(item.id)).toEqual([{ id: source.referenceImageId }]);
    expect((await file(source.referenceImageId)).status).toBe(200);
  });
});
