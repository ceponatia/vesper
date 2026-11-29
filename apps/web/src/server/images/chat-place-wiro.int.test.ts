import { and, eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { REFERENCE_MODEL_SLUG } from "@/contracts/images/image-workflow-defaults";
import { chatSceneMemorySchema, type ScenePlace } from "@/contracts/turns/chat-scene-memory";
import {
  apiRequest, bindAuthUser, endTestPool, expectJson, probeIntegrationDb, purgeOwnerRows,
  routeCtx, seedTestUser, testPngBuffer, withTempDataRoot, type TempDataRoot,
} from "@/server/test-support";
import { POST as createProfile } from "@/app/api/admin/self/image-models/[modelId]/profiles/route";
import { PATCH as setDefault } from "@/app/api/admin/self/image-models/defaults/route";
import { characterChats, characters, chatParticipants, db, imageModelProfiles, imageProviderTasks, images } from "../db";
import { runChatPlaceImage } from "../engine/chat-reference-images";
import { loadChatScenario, saveChatScenario } from "../engine/chat-state/store";
import { imageMeta, readImageBytes } from "./asset-storage";
import { purgeRetiredFailedRows } from "./asset-maintenance";
import { loadImageCatalog } from "./image-model-catalog";
import { loadImageModelProfiles } from "./model-profiles";

const auth = vi.hoisted(() => ({ user: { id: "", email: "", name: "Place image admin", role: "admin" as const } }));
vi.mock("@/server/auth", async () => (await import("@/server/test-support")).routeAuthModule(auth));
const ready = await probeIntegrationDb("Wiro Chat Place", "image_provider_tasks");
let ownerId = "";
let temp: TempDataRoot | undefined;

beforeAll(async () => {
  if (!ready) return;
  temp = await withTempDataRoot("vesper-chat-place-wiro");
  const owner = await seedTestUser("chat-place-wiro", { role: "admin" });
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

function place(name: string, sketchGeneration = `${name}-original`): ScenePlace {
  return { name, sketch: `An empty ${name} with walnut shelves.`, sketchGeneration, connections: [], details: [] };
}

describe.runIf(ready)("Wiro places through the background job", () => {
  it("reserves by named sketch, recovers the original receipt, and publishes only to a matching live entry", async () => {
    vi.stubEnv("OPENROUTER_API_KEY", "unused-place-key");
    vi.stubEnv("REPLICATE_API_TOKEN", "unused-replicate-place-key");
    vi.stubEnv("AI_FAKE", undefined);
    vi.stubEnv("WIRO_API_KEY", "synthetic-wiro-place-key");
    vi.stubEnv("WIRO_SECRET", "synthetic-wiro-place-secret");

    const [character] = await db().insert(characters).values({ ownerId, name: "Test resident" }).returning({ id: characters.id });
    if (!character) throw new Error("Missing place character fixture");
    const names = ["Study", "Garden", "Hall", "Lost", "Attic", "Pantry"];
    const [chat] = await db().insert(characterChats).values({
      ownerId, sceneMemory: { current: "Study", places: names.map((name) => place(name)) },
    }).returning({ id: characterChats.id });
    if (!chat) throw new Error("Missing place chat fixture");
    await db().insert(chatParticipants).values({ chatId: chat.id, characterId: character.id, memoryGroupId: "place-test-roster" });

    const readMemory = async () => {
      const [row] = await db().select({ memory: characterChats.sceneMemory }).from(characterChats).where(eq(characterChats.id, chat.id));
      return chatSceneMemorySchema.parse(row?.memory);
    };
    const findPlace = async (name: string) => (await readMemory()).places.find((entry) => entry.name === name);
    const saveMemory = async (memory: Awaited<ReturnType<typeof readMemory>>) => {
      await db().update(characterChats).set({ sceneMemory: memory }).where(eq(characterChats.id, chat.id));
    };
    const render = (placeName: string) => runChatPlaceImage({ chatId: chat.id, characterId: character.id, placeName });
    const assetForPlace = async (name: string) => {
      const rows = await db().select().from(images).where(and(eq(images.chatId, chat.id), eq(images.kind, "chat_place")));
      return rows.find((row) => imageMeta(row.meta).placeName === name);
    };
    const png = await testPngBuffer(96, 64);
    let allowHallDownload = false;
    const submits = new Map<string, number>();
    const cleaned = new Set<string>();
    const byToken = new Map<string, { name: string; task: string }>();
    let releaseGate: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => { releaseGate = resolve; });
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith("/Tool/Detail")) {
        const body = JSON.parse(String(init?.body)) as { slugowner: string; slugproject: string };
        const matches = `wiro/${body.slugowner}/${body.slugproject}` === REFERENCE_MODEL_SLUG;
        return Response.json({ result: matches, errors: [], tool: matches ? [{
          ...body, parameters: [{ items: [
            { id: "prompt", type: "textarea", required: true },
            { id: "inputImage", type: "combinefileinput", maxFiles: 10 },
            { id: "width", type: "integer", min: 240, max: 4096, defaultvalue: 1024 },
            { id: "height", type: "integer", min: 240, max: 4096, defaultvalue: 1024 },
          ] }],
        }] : [] });
      }
      if (url === `https://api.wiro.ai/v1/Run/${REFERENCE_MODEL_SLUG.slice("wiro/".length)}`) {
        const payload = JSON.parse(String(init?.body)) as { prompt: string };
        const name = names.find((candidate) => payload.prompt.startsWith(`An establishing shot of ${candidate}:`));
        if (!name) throw new Error("Unexpected place provider request");
        const count = (submits.get(name) ?? 0) + 1;
        submits.set(name, count);
        expect(payload).toMatchObject({ prompt: expect.stringContaining("No people anywhere in frame"), width: expect.any(Number), height: expect.any(Number) });
        expect(payload).not.toHaveProperty("inputImage");
        if (count === 1 && (name === "Study" || name === "Attic" || name === "Pantry")) await gate;
        if (name === "Lost") return new Response(null, { status: 503 });
        const task = String(320001 + names.indexOf(name));
        const token = `private-place-token-${name}`;
        byToken.set(token, { name, task });
        return Response.json({ result: true, errors: [], taskid: task, socketaccesstoken: token });
      }
      if (url.endsWith("/Task/Detail") || url.endsWith("/Task/InputOutputDelete")) {
        const { tasktoken } = JSON.parse(String(init?.body)) as { tasktoken: string };
        const task = byToken.get(tasktoken);
        if (!task) throw new Error("Missing provider task fixture");
        const [receipt] = await db().select().from(imageProviderTasks)
          .where(and(eq(imageProviderTasks.ownerId, ownerId), eq(imageProviderTasks.taskId, task.task)));
        if (!receipt) throw new Error("Wiro receipt must exist before polling or cleanup");
        expect(receipt.token).toBe(tasktoken);
        if (url.endsWith("/Task/InputOutputDelete")) {
          const row = await assetForPlace(task.name);
          expect(row?.status).toBe("ready");
          expect(receipt.importedImageId).toBe(receipt.imageId);
          expect((await findPlace(task.name))?.imageId).toBe(receipt.imageId);
          expect(row && await readImageBytes(row)).not.toBeNull();
          cleaned.add(task.name);
          return Response.json({ result: true, errors: [] });
        }
        return Response.json({ result: true, errors: [], tasklist: [{
          id: task.task, status: "task_postprocess_end", pexit: 0,
          outputs: [{ url: `https://cdn.wiro.ai/${task.name}.png`, contenttype: "image/png" }],
        }] });
      }
      if (url.startsWith("https://cdn.wiro.ai/")) {
        if (url.endsWith("/Hall.png") && !allowHallDownload) return new Response(null, { status: 503 });
        return new Response(new Uint8Array(png));
      }
      throw new Error("Unexpected request in synthetic Wiro Place provider");
    }));

    const model = (await loadImageCatalog()).find(({ slug }) => slug === REFERENCE_MODEL_SLUG);
    const oldDefault = (await loadImageModelProfiles()).find(({ task, enabled, isDefault }) => task === "chat_place" && enabled && isDefault);
    if (!model || !oldDefault) throw new Error("Missing the reviewed model or current Chat Place profile");
    const path = `/api/admin/self/image-models/${encodeURIComponent(model.id)}/profiles`;
    const { profile } = await expectJson<{ profile: { id: string } }>(await createProfile(apiRequest(path, {
      method: "POST", body: {
        key: "chat-place-standard", label: "Synthetic Wiro Chat Place", task: "chat_place", operation: "generate",
        promptStrategy: "text_to_image_description",
      },
    }), routeCtx({ modelId: model.id })), 201);
    const choose = (profileId: string) => setDefault(apiRequest("/api/admin/self/image-models/defaults", {
      method: "PATCH", body: { key: "chat_place", profileId },
    }), routeCtx());
    let inflight: Promise<void>[] = [];
    try {
      await expectJson(await choose(profile.id), 200);
      const snapshot = await loadChatScenario(chat.id);
      if (!snapshot) throw new Error("Missing scenario snapshot");
      const study = render("Study");
      const attic = render("Attic");
      const pantry = render("Pantry");
      inflight = [study, attic, pantry];
      await vi.waitFor(() => {
        for (const name of ["Study", "Attic", "Pantry"]) expect(submits.get(name)).toBe(1);
      }, { timeout: 8_000 });

      // Duplicate case-insensitive triggers converge while another place can finish.
      await Promise.all([render("  study "), render("Garden")]);
      expect(submits.get("Study")).toBe(1);
      expect(cleaned.has("Garden")).toBe(true);
      const recent = await readMemory();
      await saveMemory({
        ...recent, current: "Garden",
        places: recent.places.filter(({ name }) => name !== "Pantry").map((entry) =>
          entry.name === "Attic" ? place("Attic", "reintroduced-same-sketch") : entry),
      });
      releaseGate();
      await Promise.all(inflight);
      // A competing publication may take the row lock first. The same job
      // can finish linking the already-saved bytes without submitting again.
      await render("Study");
      expect(submits.get("Study")).toBe(1);
      expect((await readMemory()).current).toBe("Garden");
      expect((await findPlace("Study"))?.imageId).toBe((await assetForPlace("Study"))?.id);
      expect(cleaned.has("Study")).toBe(true);
      expect((await findPlace("Attic"))?.imageId).toBeUndefined();
      expect(await findPlace("Pantry")).toBeUndefined();
      expect(cleaned.has("Attic")).toBe(false);
      expect(cleaned.has("Pantry")).toBe(false);

      // A turn that started before image publication must not undo it.
      await saveChatScenario(chat.id, { ...snapshot, sceneMemory: { ...snapshot.sceneMemory, current: "Garden" } });
      expect((await findPlace("Study"))?.imageId).toBeDefined();
      expect((await findPlace("Pantry"))?.imageId).toBeUndefined();

      await render("Hall");
      const failed = await assetForPlace("Hall");
      if (!failed) throw new Error("Missing the interrupted hall image");
      expect(failed.status).toBe("failed");
      expect(JSON.stringify(failed.meta)).not.toMatch(/private-place-token|320003|Hall\.png/);
      allowHallDownload = true;
      await render("Hall");
      expect((await findPlace("Hall"))?.imageId).toBe(failed.id);
      expect(submits.get("Hall")).toBe(1);
      expect(cleaned.has("Hall")).toBe(true);

      await render("Lost");
      const lost = await assetForPlace("Lost");
      expect(lost?.status).toBe("failed");
      if (!lost) throw new Error("Missing the unconfirmed place submission");
      expect(await purgeRetiredFailedRows([lost.id], ownerId)).toEqual([]);
      await expectJson(await choose(oldDefault.id), 200);
      await render("Lost");
      expect(submits.get("Lost")).toBe(1);
      expect((await findPlace("Lost"))?.imageId).toBeUndefined();
    } finally {
      releaseGate();
      await Promise.allSettled(inflight);
      await db().delete(imageModelProfiles).where(eq(imageModelProfiles.id, profile.id));
      await db().update(imageModelProfiles).set({ isDefault: true }).where(eq(imageModelProfiles.id, oldDefault.id));
    }
  }, 35_000);
});
