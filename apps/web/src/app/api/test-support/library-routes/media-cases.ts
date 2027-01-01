import { and, eq, sql } from "drizzle-orm";
import { pinnedImageModelVersion } from "@vesper/image-system/catalog";
import { createReplicateClient } from "@vesper/image-system/server/replicate";
import { describe, expect, it, vi } from "vitest";
import { characters, db, imageGeneratorRuns, images, jobs } from "@/server/db";
import { disableSafetyChecker, isDemoMode, replicateClient } from "@/server/ai";
import { imageMeta, resolveImageProfileForTask } from "@/server/images";
import type { ImageRunReport } from "@vesper/image-system";
import type { CharacterMediaJobsResponse } from "@/contracts";
import {
  apiRequest,
  attr,
  canonicalImageRow,
  expectApiError,
  expectJson,
  makeProfile,
  purgeOwnerRows,
  routeCtx,
  seedTestUser,
  testPngBuffer,
  withAuthUser,
  type TestAuthState,
} from "@/server/test-support";
import { GET as getCharacterRoute } from "../../characters/[id]/route";
import { POST as avatarRoute } from "../../characters/[id]/avatar/route";
import { GET as mediaJobsRoute } from "../../characters/[id]/media-jobs/route";
import { GET as listPortraitsRoute, POST as portraitRoute } from "../../characters/[id]/portraits/route";
import { DELETE as deletePortraitRoute, GET as getPortraitRoute } from "../../characters/[id]/portraits/[imageId]/route";
import { POST as promotePortraitRoute } from "../../characters/[id]/portraits/[imageId]/promote/route";
import { GET as imageFileRoute } from "../../images/[id]/file/route";
import { POST as itemImagesBatchRoute } from "../../items/images/route";
import { POST as locationImagesBatchRoute } from "../../locations/images/route";

export function registerLibraryMediaCases({ ready, authState, noParams, getCharacterId, waitForJob }: {
  ready: boolean;
  authState: TestAuthState & { signedIn: boolean };
  noParams: ReturnType<typeof routeCtx<Record<string, never>>>;
  getCharacterId: () => string;
  waitForJob: (jobId: string, timeoutMs?: number) => Promise<typeof jobs.$inferSelect>;
}): void {
  describe.skipIf(!ready)("batch entity images: malformed body must 400, never widen scope (codebase-review A4)", () => {
    it("rejects invalid JSON instead of queueing an unscoped paid batch", async () => {
      for (const [route, url] of [
        [itemImagesBatchRoute, "/api/items/images"],
        [locationImagesBatchRoute, "/api/locations/images"],
      ] as const) {
        // A string body rides through verbatim, so the handler really does see
        // `{not json` rather than a JSON-encoded string of it.
        await expectApiError(await route(apiRequest(url, { body: "{not json" }), noParams), 400);
      }
    });

    it("still accepts an empty object as the deliberate generate-all scope", async () => {
      // {} (no ids) is the client's "all missing" request — must not 400. AI_FAKE
      // makes any queued render a no-op placeholder; the assertion is only the status.
      const res = await itemImagesBatchRoute(apiRequest("/api/items/images", { body: {} }), noParams);
      expect([200, 202]).toContain(res.status);
    });
  });

  describe.skipIf(!ready)("images: avatar job, portraits, serving", () => {
    let avatarImageId = "";
    let variantImageId = "";

    it("runs the avatar job and serves the file with immutable caching", async () => {
      const characterId = getCharacterId();
      const { jobId } = await expectJson<{ jobId: string }>(
        await avatarRoute(
          apiRequest(`/api/characters/${characterId}/avatar`, { body: { style: "stylized" } }),
          routeCtx({ id: characterId }),
        ),
        202,
      );
      const job = await waitForJob(jobId);
      expect(job.status).toBe("done");
      avatarImageId = (job.payload as { imageId: string }).imageId;

      const [imageRow] = await db().select().from(images).where(eq(images.id, avatarImageId)).limit(1);
      expect(imageRow?.status).toBe("ready");
      expect((imageRow?.meta as { demo?: boolean }).demo).toBe(true);
      const [charRow] = await db().select().from(characters).where(eq(characters.id, characterId)).limit(1);
      expect(charRow?.avatarImageId).toBe(avatarImageId);
      // A generated portrait is a CANDIDATE: it is not accepted, and it starts no
      // identity-pack preparation. Acceptance is the only trigger, so re-adding the
      // old post-generation queue call fails here.
      expect(charRow?.acceptedAvatarImageId).toBeNull();
      const packJobs = await db()
        .select({ id: jobs.id })
        .from(jobs)
        .where(and(eq(jobs.type, "identity_pack"), sql`${jobs.payload} ->> 'characterId' = ${characterId}`));
      expect(packJobs).toHaveLength(0);

      const file = await imageFileRoute(apiRequest(`/api/images/${avatarImageId}/file`), routeCtx({ id: avatarImageId }));
      expect(file.status).toBe(200);
      expect(file.headers.get("content-type")).toBe("image/webp");
      expect(file.headers.get("cache-control")).toContain("immutable");

      const preview = await imageFileRoute(
        apiRequest(`/api/images/${avatarImageId}/file?preview=live`), routeCtx({ id: avatarImageId }),
      );
      expect(preview.status).toBe(200);
      expect(preview.headers.get("cache-control")).toBe("private, no-store");
    });

    it("404s for missing and non-ready images", async () => {
      // The file route serves bytes, not an envelope, so these stay status-only.
      const missing = await imageFileRoute(apiRequest("/api/images/nope/file"), routeCtx({ id: "nope" }));
      expect(missing.status).toBe(404);
      const [pendingRow] = await db()
        .insert(images)
        .values(canonicalImageRow({ ownerId: authState.user.id, kind: "entity" as const, entityKind: "world" as const }))
        .returning();
      if (!pendingRow) throw new Error("failed to insert pending image");
      const pending = await imageFileRoute(
        apiRequest(`/api/images/${pendingRow.id}/file`),
        routeCtx({ id: pendingRow.id }),
      );
      expect(pending.status).toBe(404);
    });

    it("generates, fetches, promotes and deletes a portrait variant", async () => {
      const characterId = getCharacterId();
      const { jobId } = await expectJson<{ jobId: string }>(
        await portraitRoute(
          apiRequest(`/api/characters/${characterId}/portraits`, {
            body: { kind: "pose", instruction: "leaning on the rail" },
          }),
          routeCtx({ id: characterId }),
        ),
        202,
      );
      const job = await waitForJob(jobId);
      expect(job.status).toBe("done");
      variantImageId = (job.payload as { imageId: string }).imageId;

      const listed = await expectJson<{ portraits: { id: string }[] }>(
        await listPortraitsRoute(apiRequest(`/api/characters/${characterId}/portraits`), routeCtx({ id: characterId })),
        200,
      );
      expect(listed.portraits.map((p) => p.id)).toContain(variantImageId);

      const single = await getPortraitRoute(
        apiRequest(`/api/characters/${characterId}/portraits/${variantImageId}`),
        routeCtx({ id: characterId, imageId: variantImageId }),
      );
      expect(single.status).toBe(200);

      const promoted = await promotePortraitRoute(
        apiRequest(`/api/characters/${characterId}/portraits/${variantImageId}/promote`, { method: "POST" }),
        routeCtx({ id: characterId, imageId: variantImageId }),
      );
      expect(promoted.status).toBe(200);
      const [charRow] = await db().select().from(characters).where(eq(characters.id, characterId)).limit(1);
      expect(charRow?.avatarImageId).toBe(variantImageId);

      const deleted = await deletePortraitRoute(
        apiRequest(`/api/characters/${characterId}/portraits/${variantImageId}`),
        routeCtx({ id: characterId, imageId: variantImageId }),
      );
      expect(deleted.status).toBe(200);
      const [afterDelete] = await db().select().from(characters).where(eq(characters.id, characterId)).limit(1);
      expect(afterDelete?.avatarImageId).toBeNull(); // promoted-then-deleted avatar never dangles

      // character detail lists remaining portraits (the original avatar)
      const detail = await expectJson<{ portraits: { id: string }[] }>(
        await getCharacterRoute(apiRequest(`/api/characters/${characterId}`), routeCtx({ id: characterId })),
      );
      expect(detail.portraits.map((p) => p.id)).toContain(avatarImageId);
    });

    it("reports a live portrait job (`rendering`) before its pending row exists", async () => {
      const characterId = getCharacterId();
      // The pending image row is reserved inside the job, after the queue 202 — a
      // hand-inserted running jobs row IS that window, deterministically. The
      // studio shows its painting tile and polls on this flag.
      const [jobRow] = await db()
        .insert(jobs)
        .values({
          type: "portrait_variant",
          status: "running",
          payload: { characterId },
          attempts: 1,
          startedAt: new Date(),
        })
        .returning({ id: jobs.id });
      if (!jobRow) throw new Error("jobs insert returned no row");

      const live = await expectJson<{ rendering: boolean }>(
        await listPortraitsRoute(apiRequest(`/api/characters/${characterId}/portraits`), routeCtx({ id: characterId })),
        200,
      );
      expect(live.rendering).toBe(true);

      await db().update(jobs).set({ status: "done", finishedAt: new Date() }).where(eq(jobs.id, jobRow.id));
      const settled = await expectJson<{ rendering: boolean }>(
        await listPortraitsRoute(apiRequest(`/api/characters/${characterId}/portraits`), routeCtx({ id: characterId })),
        200,
      );
      expect(settled.rendering).toBe(false);
    });
  });

  describe.skipIf(!ready)("canonical avatar image-system reports", () => {
    interface PortraitEvidence {
      id: string;
      status: string;
      prompt: string;
      recoverable: boolean;
      meta: { runReport?: ImageRunReport; request?: unknown; candidates?: { group: string; index: number }; error?: string };
    }

    it("submits the production request and exposes separate safe candidate outcomes through both portrait reads", async () => {
      const owner = await seedTestUser("avatar-image-system", { role: "admin" });
      const outsider = authState.user.id;
      const demoMode = vi.mocked(isDemoMode);
      const client = vi.mocked(replicateClient);
      try {
        await withAuthUser(authState, { id: owner.id }, async () => {
          const profile = makeProfile({ attributes: [
            attr("identity.apparent_age", "late_twenties"),
            attr("identity.gender", "female"),
            attr("skin.tone", "brown"),
            attr("hair.color", "platinum"),
            attr("hair.length", "shoulder_length"),
            attr("eyes.color", "blue"),
            attr("face.shape", "oval"),
            attr("build.frame", "sturdy"),
            attr("build.weight_presentation", "soft"),
          ] });
          const [subject, sibling] = await db().insert(characters).values([
            { ownerId: owner.id, name: "Avatar Evidence", profile },
            { ownerId: owner.id, name: "Other Character" },
          ]).returning();
          if (!subject || !sibling) throw new Error("avatar test characters were not inserted");
          const { id } = subject;
          const resolved = await resolveImageProfileForTask("portrait", null);
          if (!resolved) throw new Error("the seeded portrait default was not resolved");
          const requestedPick = resolved.profile.id;
          expect(resolved.model.slug).toBe("qwen/qwen-image-2512");
          const version = pinnedImageModelVersion(resolved.model) ?? "observed-test-revision";
          const png = await testPngBuffer();
          const timing = {
            created_at: "2020-01-01T00:00:00.000Z",
            started_at: "2020-01-01T00:00:00.100Z",
            completed_at: "2020-01-01T00:00:00.600Z",
            metrics: { predict_time: 0.5 },
          };
          const submits: { path: string; body: { version?: string; input: Record<string, unknown> } }[] = [];
          const providerError = "Contact https://replicate.delivery/signed?secret=private-provider-error";
          const fetchMock = vi.spyOn(globalThis, "fetch").mockImplementation(async (url, init) => {
            if (init?.method !== "POST" || new URL(String(url)).origin !== "https://api.replicate.com") {
              throw new Error("unexpected request in the offline avatar test");
            }
            const path = new URL(String(url)).pathname;
            const body = JSON.parse(String(init.body)) as (typeof submits)[number]["body"];
            submits.push({ path, body });
            return submits.length === 2
              ? Response.json({ id: "private-failed-prediction", status: "failed", version, error: providerError, ...timing })
              : Response.json({
                  id: `private-prediction-${submits.length}`, status: "succeeded", version,
                  output: `data:image/png;base64,${png.toString("base64")}`, ...timing,
                });
          });
          demoMode.mockReturnValue(false);
          client.mockReturnValue(createReplicateClient({
            apiToken: "offline-fixture-only",
            safetyCheckerDisabled: disableSafetyChecker(),
            predictionTimeoutMs: 30_000,
          }));

          const portraitUrl = `/api/characters/${id}/portraits`;
          const detail = (imageId: string, parent = id) => getPortraitRoute(
            apiRequest(`/api/characters/${parent}/portraits/${imageId}`),
            routeCtx({ id: parent, imageId }),
          );
          const list = () => listPortraitsRoute(apiRequest(portraitUrl), routeCtx({ id }));
          const queue = (body: Record<string, unknown>) => avatarRoute(
            apiRequest(`/api/characters/${id}/avatar`, {
              body: { authoringRevision: subject.authoringRevision, modelId: requestedPick, ...body },
            }),
            routeCtx({ id }),
          );

          try {
            await expectJson(await queue({ modelId: "unavailable-test-pick" }), 400);
            expect(submits).toHaveLength(0);
            const queued = await expectJson<{ jobId: string; requestId: string }>(
              await queue({ candidates: 2, requestId: "client-portrait-group" }), 202,
            );
            expect(queued).toEqual({ jobId: expect.any(String) as unknown, characterId: id, requestId: "client-portrait-group" });
            const job = await waitForJob(queued.jobId);
            expect(job.status).toBe("done");
            const [firstId, secondId] = (job.payload as { imageIds: string[] }).imageIds;
            if (!firstId || !secondId) throw new Error("the job omitted a candidate");
            expect(new Set([firstId, secondId, queued.jobId, queued.requestId]).size).toBe(4);

            const first = (await expectJson<{ image: PortraitEvidence }>(await detail(firstId))).image;
            const second = (await expectJson<{ image: PortraitEvidence }>(await detail(secondId))).image;
            expect(first.status).toBe("ready");
            expect(second.status).toBe("failed");
            expect(first.meta.candidates?.group).toEqual(second.meta.candidates?.group);
            expect([first.meta.candidates?.index, second.meta.candidates?.index]).toEqual([1, 2]);
            const appliedSeed = first.meta.runReport?.planned?.controls.seed;
            expect(appliedSeed).toEqual(expect.any(Number));
            expect(submits).toHaveLength(2);
            for (const { path, body } of submits) {
              expect(path).toBe("/v1/models/qwen/qwen-image-2512/predictions");
              expect(body).not.toHaveProperty("version");
              expect(body.input).toMatchObject({
                prompt: first.prompt,
                aspect_ratio: "3:4",
                seed: expect.any(Number) as unknown,
                disable_safety_checker: disableSafetyChecker(),
                output_format: resolved.model.outputFormat,
              });
              expect(body.input).not.toHaveProperty("image");
            }
            expect(submits[0]?.body.input.seed).toBe(appliedSeed);
            expect(first.prompt).toMatch(/platinum hair/i);
            for (const [row, outcome] of [[first, "succeeded"], [second, "failed"]] as const) {
              expect(row.meta.request).toEqual({ id: queued.requestId, candidates: 2 });
              expect(row.meta.runReport).toMatchObject({
                runId: row.id, outcome,
                selection: {
                  requested: requestedPick, resolution: "honored",
                  resolved: { provider: "replicate", model: resolved.model.slug, revision: null },
                  actual: { provider: "replicate", model: resolved.model.slug, revision: version },
                },
                submission: { state: "confirmed", count: 1, shape: { field: "aspect_ratio", value: "3:4" } },
                attempts: [{ outcome, queuedMs: 100, renderMs: 500 }],
                usage: null, cost: { source: "unknown", amount: null, unit: null },
              });
            }
            expect(second.meta.error).toBe("The selected provider could not deliver an image.");
            const [storedFailure] = await db().select({ meta: images.meta }).from(images).where(eq(images.id, secondId));
            expect(imageMeta(storedFailure?.meta)).toMatchObject({
              render: { predictionId: "private-failed-prediction" }, runReport: second.meta.runReport,
            });
            const [afterCandidates] = await db().select().from(characters).where(eq(characters.id, id));
            expect(afterCandidates?.avatarImageId).toBeNull();
            expect(afterCandidates?.acceptedAvatarImageId).toBeNull();

            // A legacy row can carry private recovery values at both metadata
            // levels. The owner gets the row and recoverability, not the receipt.
            const [legacy, wrongKind] = await db().insert(images).values([
              canonicalImageRow({ ownerId: owner.id, kind: "portrait_variant" as const, entityKind: "character" as const, entityId: id,
                status: "failed" as const, meta: {
                  recoveryClaim: "private-lease-token",
                  render: {
                    modelSlug: "civitai/qwen-image-2.1",
                    predictionId: "private-workflow",
                    undeliveredOutputId: "private-blob",
                    cleanupToken: "private-cleanup",
                  },
                  error: providerError,
                },
              }),
              canonicalImageRow({ ownerId: owner.id, kind: "scene" as const, entityKind: "character" as const, entityId: id }),
            ]).returning();
            if (!legacy || !wrongKind) throw new Error("portrait authorization fixtures were not inserted");

            const legacyDetail = await expectJson<{ image: PortraitEvidence }>(await detail(legacy.id));
            expect(legacyDetail.image.meta).not.toHaveProperty("runReport");
            expect(legacyDetail.image.recoverable).toBe(true);
            const listed = await expectJson<{ portraits: PortraitEvidence[]; rendering: boolean }>(await list());
            expect(listed.rendering).toBe(false);
            expect(listed.portraits.find((row) => row.id === firstId)?.meta.runReport).toEqual(first.meta.runReport);
            expect(listed.portraits.find((row) => row.id === secondId)?.meta.runReport).toEqual(second.meta.runReport);
            expect(listed.portraits.find((row) => row.id === legacy.id)?.recoverable).toBe(true);
            expect(listed.portraits.map((row) => row.id)).not.toContain(wrongKind.id);
            expect(JSON.stringify([first, second, legacyDetail, listed])).not.toMatch(
              /private-(?:prediction|failed|blob|workflow|cleanup|lease|provider-error)|undeliveredOutputId|cleanupToken|recoveryClaim/,
            );

            await withAuthUser(authState, { id: outsider }, async () => {
              expect((await detail(firstId)).status).toBe(404);
              expect((await list()).status).toBe(404);
            });
            expect((await detail(firstId, sibling.id)).status).toBe(404);
            expect((await detail(wrongKind.id)).status).toBe(404);
            authState.signedIn = false;
            try {
              expect((await detail(firstId)).status).toBe(401);
              expect((await list()).status).toBe(401);
            } finally {
              authState.signedIn = true;
            }

            const media = await expectJson<CharacterMediaJobsResponse>(await mediaJobsRoute(
              apiRequest(`/api/characters/${id}/media-jobs`), routeCtx({ id }),
            ));
            expect(media.jobs.find(({ id: jobId }) => jobId === queued.jobId)?.results).toEqual([
              { kind: "image", id: firstId, imageId: firstId },
            ]);
            expect(JSON.stringify(media)).not.toMatch(/runReport|private-/);

            const replay = await expectJson<{ jobId: string }>(await queue({
              retry: { mode: "same_composition", sourceImageId: firstId },
            }), 202);
            expect((await waitForJob(replay.jobId)).status).toBe("done");
            expect(submits).toHaveLength(3);
            expect(submits[2]).toMatchObject({
              path: "/v1/predictions", body: { version, input: { seed: appliedSeed, aspect_ratio: "3:4", prompt: first.prompt } },
            });

            const refused = await expectJson<{ jobId: string }>(await queue({
              retry: { mode: "same_composition", sourceImageId: wrongKind.id },
            }), 202);
            const refusedJob = await waitForJob(refused.jobId);
            const refusedId = (refusedJob.payload as { imageId: string }).imageId;
            const refusedRow = (await expectJson<{ image: PortraitEvidence }>(await detail(refusedId))).image;
            expect(refusedRow.status).toBe("failed");
            expect(refusedRow.meta.runReport).toMatchObject({
              runId: refusedId, outcome: "refused", submission: { state: "not_sent", count: 0 }, attempts: [],
            });
            expect(submits).toHaveLength(3);
            expect(await db().select().from(imageGeneratorRuns).where(eq(imageGeneratorRuns.ownerId, owner.id))).toEqual([]);
          } finally {
            client.mockReset();
            demoMode.mockReset();
            fetchMock.mockRestore();
          }
        });
      } finally {
        await purgeOwnerRows([owner.id]);
      }
    }, 30_000);
  });
}
