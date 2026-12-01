import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { GET as listGeneratorUploads } from "@/app/api/admin/self/image-generator/uploads/route";
import { GET as getPoses, POST as postPose } from "@/app/api/chats/[chatId]/scene/poses/route";
import { GET as getImageFile } from "@/app/api/images/[id]/file/route";
import type { ImageGeneratorUpload } from "@/contracts/images/image-generator-upload";
import type { ScenePoseChoices } from "@/contracts/images/scene-pose";
import { checkStorageQuota } from "@/server/api/quota";
import { db, images, jobs } from "@/server/db";
import {
  apiRequest,
  bindAuthUser,
  emptyChatFixture,
  endTestPool,
  expectJson,
  newChat,
  probeIntegrationDb,
  purgeOwnerRows,
  routeCtx,
  seedChatFixture,
  testPngDataUrl,
  withAuthUser,
  withTempDataRoot,
  type TempDataRoot,
} from "@/server/test-support";
import { readOwnedImageBytes } from "./owned-image-reads";
import { loadScenePoseUpload } from "./scene-pose-upload";
import { uploadImageGeneratorReference, uploadScenePoseReference } from "./upload";

const auth = vi.hoisted(() => ({ user: { id: "", email: "", name: "Scene Pose", role: "user" as const } }));
vi.mock("@/server/auth", async () => (await import("@/server/test-support")).routeAuthModule(auth));

const ready = await probeIntegrationDb("scene-pose-upload", "images");
let owner = emptyChatFixture();
let other = emptyChatFixture();
let temp: TempDataRoot | undefined;

beforeAll(async () => {
  if (!ready) return;
  temp = await withTempDataRoot("vesper-scene-pose-upload-int");
  owner = await seedChatFixture({ slug: "scene-pose-owner", role: "user" });
  other = await seedChatFixture({ slug: "scene-pose-other", role: "admin" });
  bindAuthUser(auth, { id: owner.userId, email: "scene-pose-owner@example.test" });
});

afterAll(async () => {
  await temp?.cleanup();
  await purgeOwnerRows([owner.userId, other.userId]);
  await endTestPool();
});

describe.runIf(ready)("owner-private pose upload across Character Chat and Image Generator", () => {
  it("saves a reusable pose without rendering and shares exactly that asset with the owner's Generator", async () => {
    const { chatId } = await newChat(owner);
    const reopened = await newChat(owner);
    const foreign = await newChat(other);
    const dataUrl = await testPngDataUrl(128, 96);
    const url = `/api/chats/${chatId}/scene/poses`;
    const ctx = routeCtx({ chatId });
    const { imageId } = await expectJson<{ imageId: string }>(
      await postPose(apiRequest(url, { body: { dataUrl, fileName: "seated.png" } }), ctx), 201,
    );
    const normal = await uploadImageGeneratorReference({ userId: owner.userId, dataUrl, fileName: "not-a-pose.png" });
    if (!normal.ok) throw new Error(normal.error);

    const [row] = await db().select().from(images).where(eq(images.id, imageId));
    expect(row).toMatchObject({
      ownerId: owner.userId, kind: "generator_output", status: "ready", chatId: null, entityId: null,
    });
    expect(row?.meta).toMatchObject({ source: "scene_pose_upload", originalName: "seated.png" });
    expect(await db().select({ id: jobs.id }).from(jobs).where(eq(jobs.chatId, chatId))).toEqual([]);
    expect(await checkStorageQuota(owner.userId)).toMatchObject({ used: row?.bytes });

    const reusable = await expectJson<ScenePoseChoices>(await getPoses(
      apiRequest(`/api/chats/${reopened.chatId}/scene/poses`), routeCtx({ chatId: reopened.chatId }),
    ), 200);
    expect(reusable.uploads).toEqual([expect.objectContaining({ imageId, source: "scene_pose_upload" })]);
    const poseBytes = await loadScenePoseUpload(owner.userId, imageId);
    expect(poseBytes).toBeInstanceOf(Buffer);
    await expect(readOwnedImageBytes(imageId, owner.userId)).resolves.toEqual(poseBytes);
    await expect(loadScenePoseUpload(owner.userId, normal.imageId)).resolves.toBeNull();

    const filePath = `/api/images/${imageId}/file`;
    const file = await getImageFile(apiRequest(filePath), routeCtx({ id: imageId }));
    expect(file.status).toBe(200);
    expect(file.headers.get("Cache-Control")).toBe("private, no-store");
    const uploadsPath = "/api/admin/self/image-generator/uploads";
    await withAuthUser(auth, { role: "admin" }, async () => {
      const { uploads } = await expectJson<{ uploads: ImageGeneratorUpload[] }>(
        await listGeneratorUploads(apiRequest(uploadsPath), routeCtx()), 200,
      );
      expect(uploads.map((upload) => upload.imageId)).toEqual(expect.arrayContaining([normal.imageId, imageId]));
    });
    await withAuthUser(auth, { id: other.userId, role: "admin" }, async () => {
      expect((await getPoses(apiRequest(url), ctx)).status).toBe(404);
      expect((await postPose(apiRequest(url, { body: { dataUrl } }), ctx)).status).toBe(404);

      const ownPicker = await expectJson<ScenePoseChoices>(await getPoses(
        apiRequest(`/api/chats/${foreign.chatId}/scene/poses`), routeCtx({ chatId: foreign.chatId }),
      ), 200);
      expect(ownPicker.uploads).toEqual([]);
      expect((await getImageFile(apiRequest(filePath), routeCtx({ id: imageId }))).status).toBe(404);
      const { uploads } = await expectJson<{ uploads: ImageGeneratorUpload[] }>(
        await listGeneratorUploads(apiRequest(uploadsPath), routeCtx()), 200,
      );
      expect(uploads).toEqual([]);
      await expect(loadScenePoseUpload(other.userId, imageId)).resolves.toBeNull();
    });
  });

  it("does not bypass exact-byte quota admission through a hidden image kind", async () => {
    vi.stubEnv("LIMIT_STORAGE_BYTES", "1");
    try {
      const dataUrl = await testPngDataUrl(32, 24);
      await expect(uploadScenePoseReference({ userId: other.userId, dataUrl })).resolves.toMatchObject({ ok: false });
    } finally {
      vi.unstubAllEnvs();
    }
  });
});
