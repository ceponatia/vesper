import { and, eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { POST as createProfile } from "@/app/api/admin/self/image-models/[modelId]/profiles/route";
import { PATCH as setDefault } from "@/app/api/admin/self/image-models/defaults/route";
import { REFERENCE_MODEL_SLUG } from "@/contracts/images/image-workflow-defaults";
import {
  apiRequest, bindAuthUser, endTestPool, expectJson, probeIntegrationDb, purgeOwnerRows,
  routeCtx, seedTestUser, testPngBuffer, withTempDataRoot, type TempDataRoot,
} from "@/server/test-support";
import { characterChats, characterChatState, characters, chatParticipants, db, imageModelProfiles, imageProviderTasks, images, items } from "../db";
import { runChatLookImage } from "../engine/chat-reference-images";
import { createImageAsset, imageMeta, readImageBytes, saveImageBuffer } from "./asset-storage";
import { latestChatLook } from "./chat-look";
import { loadImageCatalog } from "./image-model-catalog";
import { recoverImageOutput } from "./image-output-recovery";
import { loadImageModelProfiles } from "./model-profiles";

const auth = vi.hoisted(() => ({ user: { id: "", email: "", name: "Look image admin", role: "admin" as const } }));
vi.mock("@/server/auth", async () => (await import("@/server/test-support")).routeAuthModule(auth));
const ready = await probeIntegrationDb("Wiro Chat Look", "image_provider_tasks");
let ownerId = "";
let temp: TempDataRoot | undefined;

beforeAll(async () => {
  if (!ready) return;
  temp = await withTempDataRoot("vesper-chat-look-wiro");
  const owner = await seedTestUser("chat-look-wiro", { role: "admin" });
  ownerId = owner.id;
  bindAuthUser(auth, owner);
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

afterAll(async () => {
  if (ownerId) {
    await db().delete(imageProviderTasks).where(eq(imageProviderTasks.ownerId, ownerId));
    await purgeOwnerRows([ownerId]);
  }
  await temp?.cleanup();
  await endTestPool();
});

describe.runIf(ready)("Wiro looks through the background job", () => {
  it("deduplicates by subject and current authority, and recovers original outputs without publishing stale looks", async () => {
    vi.stubEnv("OPENROUTER_API_KEY", "unused-look-key");
    vi.stubEnv("REPLICATE_API_TOKEN", "unused-replicate-look-key");
    vi.stubEnv("AI_FAKE", undefined);
    vi.stubEnv("WIRO_API_KEY", "synthetic-wiro-look-key");
    vi.stubEnv("WIRO_SECRET", "synthetic-wiro-look-secret");

    const adultProfile = { age: "33", attributes: [{ id: "identity.apparent_age", value: "early_thirties", source: "base" }] };
    const [alice, robin] = await db().insert(characters).values([
      { ownerId, name: "Look subject Ada", profile: adultProfile }, { ownerId, name: "Look subject Robin", profile: adultProfile },
    ]).returning({ id: characters.id });
    const [chat] = await db().insert(characterChats).values({ ownerId }).returning({ id: characterChats.id });
    if (!alice || !robin || !chat) throw new Error("Missing look roster");
    await db().insert(chatParticipants).values([
      { chatId: chat.id, characterId: alice.id, memoryGroupId: "roster-ada" },
      { chatId: chat.id, characterId: robin.id, memoryGroupId: "roster-robin" },
    ]);
    await db().insert(characterChatState).values([
      { chatId: chat.id, characterId: alice.id },
      { chatId: chat.id, characterId: robin.id },
    ]);
    const png = await testPngBuffer(64, 80);
    const portrait = await testPngBuffer(1024, 1280);
    const acceptPortrait = async (characterId: string) => {
      const asset = await createImageAsset({ ownerId, entityKind: "character", entityId: characterId, kind: "avatar" });
      expect((await saveImageBuffer(asset.id, portrait))?.status).toBe("ready");
      await db().update(characters).set({ acceptedAvatarImageId: asset.id }).where(eq(characters.id, characterId));
      return asset.id;
    };
    await acceptPortrait(alice.id);
    await acceptPortrait(robin.id);
    const activatingScene = await createImageAsset({ ownerId, chatId: chat.id, kind: "scene" });
    expect((await saveImageBuffer(activatingScene.id, png))?.status).toBe("ready");
    const setOutfit = async (name: string) => {
      const [coat] = await db().insert(items).values({
        ownerId, kind: "clothing", name, definition: { coverage: ["chest"], category: "outerwear" },
      }).returning({ id: items.id });
      if (!coat) throw new Error("Missing coat fixture");
      await db().update(characterChatState).set({ wornItemIds: [coat.id], wardrobeKnown: true })
        .where(and(eq(characterChatState.chatId, chat.id), eq(characterChatState.characterId, alice.id)));
    };
    const render = (characterId: string, retryOnly = false) => runChatLookImage({ chatId: chat.id, characterId, retryOnly });
    const looks = () => db().select().from(images).where(and(eq(images.chatId, chat.id), eq(images.kind, "chat_look")));
    const published = async (characterId: string) => (await looks()).find((row) =>
      row.entityId === characterId && imageMeta(row.meta).chatReferencePublished === true);

    const expected = ["first", "other", "stalePortrait", "newPortrait", "interrupted", "staleAppearance", "current", "lost"];
    const submissions: string[] = [];
    const tasks = new Map<string, { name: string; taskId: string; imageId?: string }>();
    const held = new Set(["first", "stalePortrait"]);
    const failedDownloads = new Set(["interrupted", "staleAppearance"]);
    const cleaned = new Set<string>();
    const gates = new Map<string, () => void>();
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith("/Tool/Detail")) {
        const body = JSON.parse(String(init?.body)) as { slugowner: string; slugproject: string };
        const matches = "wiro/" + body.slugowner + "/" + body.slugproject === REFERENCE_MODEL_SLUG;
        return Response.json({ result: matches, errors: [], tool: matches ? [{
          ...body, parameters: [{ items: [
            { id: "prompt", type: "textarea", required: true },
            { id: "inputImage", type: "combinefileinput", maxFiles: 10 },
            { id: "width", type: "integer", min: 240, max: 4096, defaultvalue: 1024 },
            { id: "height", type: "integer", min: 240, max: 4096, defaultvalue: 1024 },
          ] }],
        }] : [] });
      }
      if (url === "https://api.wiro.ai/v1/Run/" + REFERENCE_MODEL_SLUG.slice("wiro/".length)) {
        const name = expected[submissions.length];
        if (!name) throw new Error("Unexpected extra look submission");
        const body = init?.body;
        if (!(body instanceof FormData)) throw new Error("Expected the reviewed endpoint to carry multipart reference bytes");
        expect(body.get("prompt")).toEqual(expect.any(String));
        expect(body.getAll("inputImage")).toHaveLength(1);
        expect(body.get("width")).toMatch(/^\d+$/);
        expect(body.get("height")).toMatch(/^\d+$/);
        submissions.push(name);
        if (held.has(name)) await new Promise<void>((resolve) => { gates.set(name, resolve); });
        if (name === "lost") return new Response(null, { status: 503 });
        const taskId = String(325000 + expected.indexOf(name));
        const token = "private-look-token-" + name;
        tasks.set(token, { name, taskId });
        return Response.json({ result: true, errors: [], taskid: taskId, socketaccesstoken: token });
      }
      if (url.endsWith("/Task/Detail") || url.endsWith("/Task/InputOutputDelete")) {
        const { tasktoken } = JSON.parse(String(init?.body)) as { tasktoken: string };
        const task = tasks.get(tasktoken);
        if (!task) throw new Error("Missing synthetic provider task");
        const [receipt] = await db().select().from(imageProviderTasks)
          .where(and(eq(imageProviderTasks.ownerId, ownerId), eq(imageProviderTasks.taskId, task.taskId)));
        if (!receipt) throw new Error("Private receipt must already exist at provider read or cleanup");
        expect(receipt.token).toBe(tasktoken);
        task.imageId = receipt.imageId;
        if (url.endsWith("/Task/InputOutputDelete")) {
          const row = (await looks()).find(({ id }) => id === receipt.imageId);
          expect(row?.status).toBe("ready");
          expect(imageMeta(row?.meta).chatReferencePublished).toBe(true);
          expect(receipt.importedImageId).toBe(receipt.imageId);
          expect(row && await readImageBytes(row)).not.toBeNull();
          cleaned.add(task.name);
          return Response.json({ result: true, errors: [] });
        }
        return Response.json({ result: true, errors: [], tasklist: [{
          id: task.taskId, status: "task_postprocess_end", pexit: "0",
          outputs: [{ url: "https://cdn.wiro.ai/" + task.name + ".png", contenttype: "image/png" }],
        }] });
      }
      if (url.startsWith("https://cdn.wiro.ai/")) {
        const name = new URL(url).pathname.slice(1, -4);
        return failedDownloads.has(name) ? new Response(null, { status: 503 }) : new Response(new Uint8Array(png));
      }
      throw new Error("Unexpected request in synthetic Wiro Look provider: " + url);
    }));

    const model = (await loadImageCatalog()).find(({ slug }) => slug === REFERENCE_MODEL_SLUG);
    const oldDefault = (await loadImageModelProfiles()).find(({ task, enabled, isDefault }) => task === "chat_look" && enabled && isDefault);
    if (!model || !oldDefault) throw new Error("Missing reviewed model or current Look profile");
    const path = "/api/admin/self/image-models/" + encodeURIComponent(model.id) + "/profiles";
    const { profile } = await expectJson<{ profile: { id: string } }>(await createProfile(apiRequest(path, {
      method: "POST", body: {
        key: "chat-look-standard", label: "Synthetic Wiro Chat Look", task: "chat_look", operation: "edit",
        promptStrategy: "instruction_edit",
      },
    }), routeCtx({ modelId: model.id })), 201);
    const choose = (profileId: string) => setDefault(apiRequest("/api/admin/self/image-models/defaults", {
      method: "PATCH", body: { key: "chat_look", profileId },
    }), routeCtx());
    const inflight: Promise<void>[] = [];
    const taskRow = async (name: string) => {
      const task = tasks.get("private-look-token-" + name);
      const row = (await looks()).find(({ id }) => id === task?.imageId);
      if (!row || !task) throw new Error("Missing persisted look for " + name);
      expect(JSON.stringify(row.meta)).not.toContain("private-look-token-");
      expect(JSON.stringify(row.meta)).not.toContain(task.taskId);
      expect(JSON.stringify(row.meta)).not.toContain("cdn.wiro.ai");
      return row;
    };
    try {
      await expectJson(await choose(profile.id), 200);
      const first = render(alice.id);
      inflight.push(first);
      await vi.waitFor(() => expect(gates.has("first")).toBe(true), { timeout: 8_000 });
      await render(alice.id);
      expect(submissions).toEqual(["first"]);
      await render(robin.id);
      const robinLook = await published(robin.id);
      expect(robinLook?.id).toBe((await taskRow("other")).id);
      gates.get("first")?.();
      await first;
      expect((await published(alice.id))?.id).toBe((await taskRow("first")).id);
      expect(cleaned).toEqual(new Set(["first", "other"]));

      await acceptPortrait(alice.id);
      const stale = render(alice.id);
      inflight.push(stale);
      await vi.waitFor(() => expect(gates.has("stalePortrait")).toBe(true), { timeout: 8_000 });
      const currentPortrait = await acceptPortrait(alice.id);
      await render(alice.id);
      const latestPortraitLook = await taskRow("newPortrait");
      gates.get("stalePortrait")?.();
      await stale;
      const staleLook = await taskRow("stalePortrait");
      expect(imageMeta(staleLook.meta).chatReferencePublished).not.toBe(true);
      expect(imageMeta(staleLook.meta).lookAcceptedPortraitId).not.toBe(currentPortrait);
      expect(cleaned.has("stalePortrait")).toBe(false);
      expect((await published(alice.id))?.id).toBe(latestPortraitLook.id);
      const staleKey = imageMeta(staleLook.meta).lookKey;
      expect(typeof staleKey).toBe("string");
      expect((await latestChatLook(chat.id, alice.id, String(staleKey), { ownerId, acceptedPortraitId: currentPortrait }))?.imageId)
        .toBe(latestPortraitLook.id);
      const [authored] = await db().select({ profile: characters.profile }).from(characters).where(eq(characters.id, alice.id));
      if (!authored) throw new Error("Missing authored character profile");
      await db().update(characters).set({ profile: { ...adultProfile, attributes: [...adultProfile.attributes, { id: "hair.color", value: "auburn", source: "base" }] } })
        .where(eq(characters.id, alice.id));
      expect(await latestChatLook(chat.id, alice.id, String(staleKey), { ownerId, acceptedPortraitId: currentPortrait })).toBeNull();
      await db().update(characters).set({ profile: authored.profile }).where(eq(characters.id, alice.id));

      await setOutfit("a blue canvas coat");
      await render(alice.id);
      const interrupted = await taskRow("interrupted");
      expect(interrupted.status).toBe("failed");
      failedDownloads.delete("interrupted");
      await render(alice.id, true);
      expect((await published(alice.id))?.id).toBe(interrupted.id);
      expect(cleaned.has("interrupted")).toBe(true);

      await setOutfit("a green canvas coat");
      await render(alice.id);
      const obsolete = await taskRow("staleAppearance");
      expect(obsolete.status).toBe("failed");
      await setOutfit("a yellow canvas coat");
      await render(alice.id);
      const current = await taskRow("current");
      failedDownloads.delete("staleAppearance");
      expect((await recoverImageOutput({ ownerId, imageId: obsolete.id })).status).not.toBe("recovered");
      expect(cleaned.has("staleAppearance")).toBe(false);
      expect((await published(alice.id))?.id).toBe(current.id);
      expect((await published(robin.id))?.id).toBe(robinLook?.id);

      await setOutfit("a white canvas coat");
      await render(alice.id);
      const lost = (await looks()).find((row) => row.entityId === alice.id && row.status === "failed" &&
        imageMeta(row.meta).wiroSubmissionStarted === true && row.id !== obsolete.id);
      expect(lost?.status).toBe("failed");
      const callsBeforeSwitch = submissions.slice();
      expect(callsBeforeSwitch).toEqual(expected);
      await expectJson(await choose(oldDefault.id), 200);
      await render(alice.id, true);
      await render(alice.id);
      expect(submissions).toEqual(callsBeforeSwitch);
      expect((await published(alice.id))?.id).toBe(current.id);
      expect((await published(robin.id))?.id).toBe(robinLook?.id);
    } finally {
      for (const release of gates.values()) release();
      await Promise.allSettled(inflight);
      await db().delete(imageModelProfiles).where(eq(imageModelProfiles.id, profile.id));
      await db().update(imageModelProfiles).set({ isDefault: true }).where(eq(imageModelProfiles.id, oldDefault.id));
    }
  }, 35_000);
});
