import { and, eq, sql } from "drizzle-orm";
import { CIVITAI_QWEN_IMAGE_21_SLUG } from "@vesper/image-system/catalog";
import { createReplicateClient } from "@vesper/image-system/server/replicate";
import sharp from "sharp";
import { describe, expect, it, vi } from "vitest";
import { characterReferenceViews, characters, db, imageReferenceViewDefaults, images, jobs } from "@/server/db";
import { disableSafetyChecker, isDemoMode, replicateClient, type CivitaiWorkflow } from "@/server/ai";
import {
  createImageAsset,
  imageMeta,
  readImageBytes,
  resolveImageProfileForTask,
  reviewReferenceView,
  saveOwnedImageBuffer,
  uploadBodyReference,
} from "@/server/images";
import type { ImageRunReport } from "@vesper/image-system";
import type { ReferenceView, ReferenceViewQueueOutcome, ReferenceViewSetSummary } from "@/contracts";
import {
  apiRequest,
  attr,
  expectJson,
  makeProfile,
  purgeOwnerRows,
  routeCtx,
  seedTestUser,
  testPngBuffer,
  testPngDataUrl,
  withAuthUser,
  type TestAuthState,
} from "@/server/test-support";
import { GET as listPortraitsRoute, POST as portraitRoute } from "../../characters/[id]/portraits/route";
import { GET as getPortraitRoute } from "../../characters/[id]/portraits/[imageId]/route";
import { POST as promotePortraitRoute } from "../../characters/[id]/portraits/[imageId]/promote/route";
import { GET as getReferenceViewsRoute } from "../../characters/[id]/reference-views/route";
import { POST as buildReferenceViewsRoute } from "../../characters/[id]/reference-views/build/route";
import { POST as regenerateReferenceViewsRoute } from "../../characters/[id]/reference-views/regenerate/route";
import { POST as recoverReferenceViewRoute } from "../../characters/[id]/reference-views/[angleId]/[wardrobe]/recover/route";

/** Start on an accepted portrait, as the Studio does before running either edit flow. */
async function seedPortraitEditSubject(ownerId: string) {
  const [subject] = await db().insert(characters).values({
    ownerId,
    name: "Portrait Edit Evidence",
    profile: makeProfile({ attributes: [attr("identity.apparent_age", "late_twenties")] }),
  }).returning({ id: characters.id });
  if (!subject) throw new Error("the edit subject did not insert");
  const asset = await createImageAsset({ ownerId, kind: "avatar", entityKind: "character", entityId: subject.id });
  const portrait = await saveOwnedImageBuffer(asset.id, ownerId, await testPngBuffer(384, 512));
  if (portrait?.status !== "ready") throw new Error("the accepted portrait did not save");
  await db().update(characters)
    .set({ avatarImageId: portrait.id, acceptedAvatarImageId: portrait.id, acceptedAt: new Date() })
    .where(eq(characters.id, subject.id));
  return { id: subject.id, portrait };
}

export function registerPortraitStudioCases({ ready, authState, civitaiTokenFixture, waitForJob }: {
  ready: boolean;
  authState: TestAuthState;
  civitaiTokenFixture: { value: string | null };
  waitForJob: (jobId: string, timeoutMs?: number) => Promise<typeof jobs.$inferSelect>;
}): void {
  describe.skipIf(!ready)("Portrait Studio edit submissions", () => {
    it("submits New Variant with the selected endpoint and promotes the ready result for its owner", async () => {
      const owner = await seedTestUser("variant-image-system", { role: "admin" });
      const { id, portrait } = await seedPortraitEditSubject(owner.id);
      const reference = await readImageBytes(portrait);
      if (!reference) throw new Error("the saved identity reference did not read");
      const png = await testPngBuffer(96, 128);
      const model = "qwen/qwen-image-edit-2511";
      const resolved = await resolveImageProfileForTask("variant", model);
      if (!resolved || resolved.model.slug !== model) throw new Error("the selected variant endpoint did not resolve");
      const path = "/v1/models/qwen/qwen-image-edit-2511/predictions";
      const submits: { path: string; body: { input: Record<string, unknown> } }[] = [];
      const uploads: Buffer[] = [];
      const fetchMock = vi.spyOn(globalThis, "fetch").mockImplementation(async (url, init) => {
        const target = new URL(String(url));
        if (target.origin !== "https://api.replicate.com") throw new Error("unexpected variant provider host");
        if (target.pathname === "/v1/files" && init?.method === "POST" && init.body instanceof FormData) {
          const content = init.body.get("content");
          if (!(content instanceof File)) throw new Error("the variant did not upload reference bytes");
          uploads.push(Buffer.from(await content.arrayBuffer()));
          const fileId = `variant-reference-${uploads.length}`;
          return Response.json({ id: fileId, urls: { get: `https://api.replicate.com/v1/files/${fileId}` } });
        }
        if (init?.method === "DELETE" && target.pathname.startsWith("/v1/files/variant-reference-")) {
          return new Response(null, { status: 204 });
        }
        if (init?.method !== "POST" || target.pathname !== path) throw new Error("unexpected variant provider request");
        submits.push({ path: target.pathname, body: JSON.parse(String(init.body)) as (typeof submits)[number]["body"] });
        const output = submits.length === 1
          ? { status: "succeeded", output: `data:image/png;base64,${png.toString("base64")}` }
          : { status: "failed", error: "private-variant-provider-error" };
        return Response.json({ id: `private-variant-prediction-${submits.length}`, version: "observed-variant-version", ...output });
      });
      const demoMode = vi.mocked(isDemoMode);
      const client = vi.mocked(replicateClient);
      demoMode.mockReturnValue(false);
      client.mockReturnValue(createReplicateClient({
        apiToken: "offline-fixture-only",
        safetyCheckerDisabled: disableSafetyChecker(),
        predictionTimeoutMs: 30_000,
      }));

      const base = `/api/characters/${id}/portraits`;
      const queue = (instruction: string) => portraitRoute(
        apiRequest(base, { body: { kind: "pose", instruction, modelId: model } }), routeCtx({ id }),
      );
      const detail = (imageId: string) => getPortraitRoute(apiRequest(`${base}/${imageId}`), routeCtx({ id, imageId }));
      const promote = (imageId: string) => promotePortraitRoute(
        apiRequest(`${base}/${imageId}/promote`, { method: "POST" }), routeCtx({ id, imageId }),
      );
      try {
        const outsider = authState.user.id;
        await withAuthUser(authState, { id: owner.id }, async () => {
          const instructions = ["leaning on a railing", "standing by a bench"];
          const results = [];
          for (const instruction of instructions) {
            const { jobId } = await expectJson<{ jobId: string }>(await queue(instruction), 202);
            const job = await waitForJob(jobId);
            expect(job.status).toBe("done");
            const { imageId } = job.payload as { imageId: string };
            const { image } = await expectJson<{
              image: { id: string; prompt: string; status: string; sourceImageId: string; meta: { runReport: ImageRunReport } };
            }>(await detail(imageId));
            results.push(image);
          }

          const [first, second] = results;
          if (!first || !second) throw new Error("a variant job did not return its row");
          expect(first.id).not.toBe(second.id);
          expect([first.status, second.status]).toEqual(["ready", "failed"]);
          expect(uploads).toEqual([reference, reference]);
          expect(submits).toHaveLength(2);
          for (const [index, row] of results.entries()) {
            const submitted = submits[index];
            const instruction = instructions[index];
            if (!instruction) throw new Error("the variant result had no matching instruction");
            expect(row.sourceImageId).toBe(portrait.id);
            expect(row.prompt).toContain(instruction);
            expect(submitted?.path).toBe(path);
            expect(submitted?.body).not.toHaveProperty("version");
            expect(submitted?.body.input).toMatchObject({
              image: [`https://api.replicate.com/v1/files/variant-reference-${index + 1}`],
              prompt: row.prompt,
              aspect_ratio: "3:4",
              go_fast: false,
              disable_safety_checker: disableSafetyChecker(),
            });
            expect(row.meta.runReport).toMatchObject({
              runId: row.id,
              operation: "edit",
              outcome: index === 0 ? "succeeded" : "failed",
              selection: {
                requested: model,
                resolution: "honored",
                endpointId: resolved.profile.id,
                actual: { provider: "replicate", model, revision: "observed-variant-version" },
              },
              planned: { aspect: 3 / 4, referenceRoles: ["identity"], controls: { fastMode: false } },
              submission: { state: "confirmed", count: 1, referenceRoles: ["identity"], shape: { field: "aspect_ratio", value: "3:4" } },
            });
          }
          const list = await expectJson<{ portraits: typeof results }>(
            await listPortraitsRoute(apiRequest(base), routeCtx({ id })),
          );
          for (const row of results) {
            expect(list.portraits.find((item) => item.id === row.id)?.meta.runReport).toEqual(row.meta.runReport);
          }
          expect(JSON.stringify([results, list])).not.toContain("private-variant-");
          await withAuthUser(authState, { id: outsider }, async () => {
            expect((await queue("foreign request")).status).toBe(404);
            expect((await detail(first.id)).status).toBe(404);
            expect((await promote(first.id)).status).toBe(404);
          });
          expect((await promote(second.id)).status).toBe(409);
          const [unpromoted] = await db().select().from(characters).where(eq(characters.id, id));
          expect(unpromoted?.avatarImageId).toBe(portrait.id);
          expect((await promote(first.id)).status).toBe(200);
          const [promoted] = await db().select().from(characters).where(eq(characters.id, id));
          expect(promoted?.avatarImageId).toBe(first.id);
          expect(promoted?.acceptedAvatarImageId).toBe(portrait.id);
          expect(submits).toHaveLength(2);
        });
      } finally {
        fetchMock.mockRestore();
        demoMode.mockReset();
        client.mockReset();
        await purgeOwnerRows([owner.id]);
      }
    });

    it("submits ordered reference-view inputs, receipts paid outputs before download, and recovers without resubmitting", async () => {
      const owner = await seedTestUser("reference-view-image-system", { role: "admin" });
      const { id, portrait } = await seedPortraitEditSubject(owner.id);
      const uploaded = await uploadBodyReference({
        characterId: id, ownerId: owner.id, slot: 1, tag: "clothed", expectedImageId: null,
        dataUrl: await testPngDataUrl(240, 320),
      });
      const body = uploaded.status === "written" ? uploaded.set.images[0] : undefined;
      if (!body) throw new Error("the body-reference fixture did not install");
      const [bodyRow] = await db().select().from(images).where(eq(images.id, body.imageId));
      const bodyBytes = bodyRow ? await readImageBytes(bodyRow) : null;
      if (!bodyBytes) throw new Error("the saved body reference did not read");
      const bodySize = await sharp(bodyBytes).metadata();

      const png = await testPngBuffer(128, 96);
      const failedSubmit = 3;
      const submissions: CivitaiWorkflow[] = [];
      const submittedWorkflows = new Map<string, unknown>();
      const recoveryReads: string[] = [];
      const startedDownloads = new Set<number>();
      const checkedReceipts = new Map<number, string>();
      let downloadsAreAvailable = false;
      const fetchMock = vi.spyOn(globalThis, "fetch").mockImplementation(async (url, init) => {
        const target = new URL(String(url));
        if (target.origin !== "https://orchestration.civitai.com") throw new Error("unexpected reference-view provider host");
        if (target.pathname === "/v2/consumer/workflows" && init?.method === "POST") {
          const workflow = JSON.parse(String(init.body)) as CivitaiWorkflow;
          const estimate = target.searchParams.get("whatif") === "true";
          if (!estimate) submissions.push(workflow);
          const number = submissions.length;
          const response = {
            ...workflow,
            id: estimate ? "estimate-view" : `private-view-workflow-${number}`,
            status: estimate ? "unassigned" : "succeeded",
            transactions: { insufficientBuzz: false },
            steps: [{
              ...workflow.steps[0],
              output: { images: estimate ? [] : [{ id: `private-view-output-${number}`, available: true }] },
            }],
          };
          if (!estimate) submittedWorkflows.set(response.id, response);
          return Response.json(response);
        }
        if (init?.method === "GET" && target.pathname.startsWith("/v2/consumer/workflows/")) {
          const workflowId = target.pathname.split("/").at(-1) ?? "";
          const response = submittedWorkflows.get(workflowId);
          if (!response) throw new Error("the recovery requested a different workflow");
          recoveryReads.push(workflowId);
          return Response.json(response);
        }

        const blob = /^\/v2\/consumer\/blobs\/private-view-output-(\d+)$/.exec(target.pathname);
        if (!blob) throw new Error("unexpected reference-view provider request");
        const number = Number(blob[1]);
        if (!startedDownloads.has(number)) {
          startedDownloads.add(number);
          // Read inside the first download, while the generating image still
          // holds its pending lease. A receipt written at settlement is too late.
          const [pending] = await db().select({ id: images.id }).from(images).where(and(
            eq(images.entityId, id),
            eq(images.kind, "reference_view"),
            eq(images.status, "pending"),
            sql`${images.meta}->'render'->>'predictionId' = ${`private-view-workflow-${number}`}`,
            sql`${images.meta}->'render'->>'undeliveredOutputId' = ${`private-view-output-${number}`}`,
          ));
          if (pending) checkedReceipts.set(number, pending.id);
        }
        return number === failedSubmit && !downloadsAreAvailable
          ? new Response(null, { status: 503 })
          : new Response(new Uint8Array(png), { headers: { "content-type": "image/png" } });
      });
      const demoMode = vi.mocked(isDemoMode);
      demoMode.mockReturnValue(false);
      civitaiTokenFixture.value = "offline-reference-fixture";

      const base = `/api/characters/${id}/reference-views`;
      const ctx = routeCtx({ id });
      const front = { angle: "front_full", wardrobe: "clothed" } satisfies ReferenceView;
      const siblings = [
        { angle: "side_left", wardrobe: "clothed" },
        { angle: "side_right", wardrobe: "clothed" },
      ] satisfies ReferenceView[];
      const read = () => getReferenceViewsRoute(apiRequest(base), ctx);
      const regenerate = () => regenerateReferenceViewsRoute(apiRequest(`${base}/regenerate`, { body: { targets: siblings } }), ctx);
      const jobRows = () => db().select({ id: jobs.id }).from(jobs).where(and(
        eq(jobs.ownerId, owner.id), eq(jobs.type, "reference_views"),
      ));
      const readSet = async () => (await expectJson<{ set: ReferenceViewSetSummary }>(await read())).set;

      const sharedKey = eq(imageReferenceViewDefaults.key, "reference");
      const [previousDefault] = await db().select().from(imageReferenceViewDefaults).where(sharedKey);
      try {
        // Exercise the Civitai receipt/recovery contract, not the rollout model.
        await db().insert(imageReferenceViewDefaults).values({ key: "reference", profileId: null })
          .onConflictDoUpdate({ target: imageReferenceViewDefaults.key, set: { profileId: null } });
        const outsider = authState.user.id;
        await withAuthUser(authState, { id: owner.id }, async () => {
          const { views: build } = await expectJson<{ views: ReferenceViewQueueOutcome }>(
            await buildReferenceViewsRoute(apiRequest(`${base}/build`, { method: "POST" }), ctx),
          );
          expect(build).toMatchObject({ queued: true, admitted: 1, targets: [{ ...front, state: "queued" }] });
          const [rootJob] = await jobRows();
          if (!rootJob) throw new Error("the root build did not queue a job");
          expect((await waitForJob(rootJob.id)).payload).toMatchObject({ built: 1, failed: 0 });

          const root = (await readSet()).views.find((view) => view.angle === front.angle && view.wardrobe === front.wardrobe);
          if (!root?.attemptId) throw new Error("the front reference view did not build");
          expect(root).toMatchObject({ state: "unreviewed", consumable: false, method: "rendered" });
          // Approve the fixture through the owner-checked write. Use the explicit
          // Regenerate route below to submit precisely these two sibling slots.
          expect(await reviewReferenceView({
            characterId: id, ownerId: owner.id, view: front, attemptId: root.attemptId,
            expectedRevision: root.reviewRevision, verdict: "approve",
          })).toMatchObject({ status: "reviewed" });
          await withAuthUser(authState, { id: outsider }, async () => {
            expect((await read()).status).toBe(404);
            expect((await regenerate()).status).toBe(404);
          });

          const { views: batch } = await expectJson<{ views: ReferenceViewQueueOutcome }>(await regenerate());
          expect(batch).toMatchObject({ queued: true, admitted: 2 });
          const siblingJob = (await jobRows()).find((row) => row.id !== rootJob.id);
          if (!siblingJob) throw new Error("the sibling builds did not queue a job");
          const settled = await waitForJob(siblingJob.id, 26_000);
          expect(settled.status).toBe("done");
          expect(settled.payload).toMatchObject({ built: 1, failed: 1 });

          const set = await readSet();
          const tiles = set.views.filter((view) => view.wardrobe === "clothed" && siblings.some(({ angle }) => angle === view.angle));
          expect(tiles.map((view) => view.state).sort()).toEqual(["failed", "unreviewed"]);
          const failure = tiles.find((view) => view.state === "failed");
          if (!failure?.attemptId) throw new Error("the failed slot did not retain its attempt");
          expect(failure).toMatchObject({ imageId: null, recoverable: true, consumable: false });
          const [failedAttempt] = await db().select().from(characterReferenceViews).where(eq(characterReferenceViews.id, failure.attemptId));
          expect(failedAttempt?.imageId).toBe(checkedReceipts.get(failedSubmit));

          expect(submissions).toHaveLength(3);
          expect(checkedReceipts.size).toBe(3);
          expect(new Set(checkedReceipts.values()).size).toBe(3);
          for (const [index, workflow] of submissions.entries()) {
            const rowId = checkedReceipts.get(index + 1);
            if (!rowId) throw new Error("receipt was absent at the first download");
            const [row] = await db().select().from(images).where(eq(images.id, rowId));
            if (!row) throw new Error("the generated reference-view row was lost");
            const request = workflow.steps[0].input;
            const failed = index + 1 === failedSubmit;
            const roles = index === 0 ? ["identity", "body"] : ["identity", "identity", "body"];
            expect(workflow).toMatchObject({ allowMatureContent: true, currencies: ["yellow"], upgradeMode: "manual" });
            expect(request).toMatchObject({
              engine: "comfy", ecosystem: "qwen", model: "2.1", operation: "editImage",
              prompt: row.prompt, resolution: 1024, quantity: 1, cfgScale: 1,
              steps: 40, sampler: "euler", scheduler: "simple", outputFormat: "jpeg", loras: {},
            });
            expect(request).not.toHaveProperty("width");
            expect(request).not.toHaveProperty("height");
            expect(request).not.toHaveProperty("negativePrompt");
            const references = request.images as string[];
            const sizes = await Promise.all(references.map(async (dataUrl) => {
              expect(dataUrl).toMatch(/^data:image\/jpeg;base64,/);
              const { width, height } = await sharp(Buffer.from(dataUrl.slice(dataUrl.indexOf(",") + 1), "base64")).metadata();
              return [width, height];
            }));
            const bodyDimensions = [bodySize.width, bodySize.height];
            expect(sizes).toEqual(index === 0 ? [[384, 512], bodyDimensions] : [[384, 512], [72, 96], bodyDimensions]);
            expect(row.sourceImageId).toBe(portrait.id);
            expect(row.status).toBe(failed ? "failed" : "ready");
            expect(imageMeta(row.meta)).toMatchObject({
              render: {
                sentReferenceRoles: roles, predictionId: `private-view-workflow-${index + 1}`,
                ...(failed ? { undeliveredOutputId: `private-view-output-${index + 1}` } : {}),
              },
              runReport: {
                runId: row.id, operation: "edit", outcome: failed ? "failed" : "succeeded",
                selection: { resolution: "default", resolved: { provider: "civitai", model: CIVITAI_QWEN_IMAGE_21_SLUG, revision: "3352534" } },
                planned: { aspect: 3 / 4, referenceRoles: roles, controls: { resolution: "1K" } },
                submission: { state: "confirmed", count: 1, shape: { field: "resolution", value: 1024 } },
              },
            });
            if (!failed) {
              expect(imageMeta(row.meta)).toMatchObject({
                width: 72, height: 96,
                render: { shape: { requestedAspect: 3 / 4, providerSize: { width: 128, height: 96 }, crop: { targetRatio: 3 / 4 } } },
              });
            }
          }

          const recover = () => recoverReferenceViewRoute(
            apiRequest(`${base}/${failure.angle}/${failure.wardrobe}/recover`, { body: { attemptId: failure.attemptId } }),
            routeCtx({ id, angleId: failure.angle, wardrobe: failure.wardrobe }),
          );
          expect(JSON.stringify(set)).not.toMatch(/private-view-|runReport/);
          await withAuthUser(authState, { id: outsider }, async () => {
            expect((await recover()).status).toBe(404);
          });
          downloadsAreAvailable = true;
          expect(await expectJson(await recover())).toMatchObject({
            view: { attemptId: failure.attemptId, state: "unreviewed", consumable: false, recoverable: false },
          });
          expect(recoveryReads).toEqual([`private-view-workflow-${failedSubmit}`]);
          expect(submissions).toHaveLength(3);
        });
      } finally {
        fetchMock.mockRestore();
        demoMode.mockReset();
        civitaiTokenFixture.value = null;
        if (previousDefault) {
          await db().update(imageReferenceViewDefaults).set({ profileId: previousDefault.profileId }).where(sharedKey);
        } else {
          await db().delete(imageReferenceViewDefaults).where(sharedKey);
        }
        await purgeOwnerRows([owner.id]);
      }
    }, 40_000);
  });
}
