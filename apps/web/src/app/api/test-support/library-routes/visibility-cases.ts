import { and, eq, inArray } from "drizzle-orm";
import type { IntimateProfile } from "@vesper/simulation-core/contracts/intimate";
import { describe, expect, it } from "vitest";
import { characterChats, characters, db, images, items, locations, socialCards } from "@/server/db";
import { saveOwnedImageBuffer, type ImageRow } from "@/server/images";
import {
  apiRequest,
  canonicalImageRow,
  expectApiError,
  expectJson,
  purgeOwnerRows,
  routeCtx,
  seedTestUser,
  testPngBuffer,
  withAuthUser,
  type TestAuthState,
} from "@/server/test-support";
import { GET as listCharactersRoute, POST as createCharacterRoute } from "../../characters/route";
import { DELETE as deleteCharacterRoute, GET as getCharacterRoute, PATCH as patchCharacterRoute } from "../../characters/[id]/route";
import { GET as listLocationsRoute, POST as createLocationRoute } from "../../locations/route";
import { POST as createItemRoute } from "../../items/route";
import { PATCH as patchItemRoute } from "../../items/[id]/route";
import { GET as imageFileRoute } from "../../images/[id]/file/route";
import { POST as cloneCharacterRoute } from "../../characters/[id]/clone/route";
import { POST as cloneItemRoute } from "../../items/[id]/clone/route";
import { POST as cloneLocationRoute } from "../../locations/[id]/clone/route";
import { POST as cloneSocialCardRoute } from "../../social-cards/[id]/clone/route";

export function registerLibraryVisibilityCases({ ready, authState, noParams, activityPreference, listItemRows }: {
  ready: boolean;
  authState: TestAuthState;
  noParams: ReturnType<typeof routeCtx<Record<string, never>>>;
  activityPreference: IntimateProfile;
  listItemRows: (query?: Record<string, string>) => Promise<{ id: string; kind: string }[]>;
}): void {
  describe.skipIf(!ready)("entity visibility", () => {
    it("public entities read cross-owner but never write; private stay owner-only", async () => {
      const mkChar = async (name: string) =>
        (
          await expectJson<{ character: { id: string } }>(
            await createCharacterRoute(apiRequest("/api/characters", { body: { name } }), noParams),
          )
        ).character.id;
      const privateId = await mkChar("Secret Muse");
      const publicId = await mkChar("Public Muse");

      const published = await expectJson<{ character: { visibility: string } }>(
        await patchCharacterRoute(
          apiRequest(`/api/characters/${publicId}`, { method: "PATCH", body: { visibility: "public" } }),
          routeCtx({ id: publicId }),
        ),
        200,
      );
      expect(published.character.visibility).toBe("public");

      const other = await seedTestUser("routes-int-vis");
      try {
        await withAuthUser(authState, { id: other.id, email: other.email }, async () => {
          // Read widens to owner-or-public: a public entity reads cross-owner, a private one 404s.
          expect(
            (await getCharacterRoute(apiRequest(`/api/characters/${publicId}`), routeCtx({ id: publicId }))).status,
          ).toBe(200);
          await expectApiError(
            await getCharacterRoute(apiRequest(`/api/characters/${privateId}`), routeCtx({ id: privateId })),
            404,
          );
          // Writes never cross owner — even on a public entity (treated as not-found).
          await expectApiError(
            await patchCharacterRoute(
              apiRequest(`/api/characters/${publicId}`, { method: "PATCH", body: { name: "hijack" } }),
              routeCtx({ id: publicId }),
            ),
            404,
          );
          await expectApiError(
            await deleteCharacterRoute(apiRequest(`/api/characters/${publicId}`), routeCtx({ id: publicId })),
            404,
          );
        });
      } finally {
        await purgeOwnerRows([other.id]);
      }

      // Owner still sees the public entity, and the cross-owner PATCH never landed.
      const ownerView = await expectJson<{ character: { name: string } }>(
        await getCharacterRoute(apiRequest(`/api/characters/${publicId}`), routeCtx({ id: publicId })),
      );
      expect(ownerView.character.name).toBe("Public Muse");

      await deleteCharacterRoute(apiRequest(`/api/characters/${publicId}`), routeCtx({ id: publicId }));
      await deleteCharacterRoute(apiRequest(`/api/characters/${privateId}`), routeCtx({ id: privateId }));
    });

    it("clones a public entity into an owned, private copy that survives source deletion", async () => {
      const owner = authState.user;
      const srcId = (
        await expectJson<{ character: { id: string } }>(
          await createCharacterRoute(
            apiRequest("/api/characters", {
              body: { name: "Shared Muse", tags: ["origin"], profile: { age: "34", intimatePreference: activityPreference } },
            }),
            noParams,
          ),
        )
      ).character.id;
      await patchCharacterRoute(
        apiRequest(`/api/characters/${srcId}`, { method: "PATCH", body: { visibility: "public" } }),
        routeCtx({ id: srcId }),
      );

      const other = await seedTestUser("routes-int-clone");
      const asOther = { id: other.id, email: other.email };
      let cloneId = "";
      try {
        await withAuthUser(authState, asOther, async () => {
          const preview = await expectJson<{ character: { profile: Record<string, unknown> }; mine: boolean }>(
            await getCharacterRoute(apiRequest(`/api/characters/${srcId}`), routeCtx({ id: srcId })),
            200,
          );
          expect(preview).toMatchObject({ mine: false, character: { profile: { age: "34" } } });
          expect(preview.character.profile).not.toHaveProperty("intimatePreference");

          cloneId = (
            await expectJson<{ id: string }>(
              await cloneCharacterRoute(
                apiRequest(`/api/characters/${srcId}/clone`, { body: {} }),
                routeCtx({ id: srcId }),
              ),
              201,
            )
          ).id;

          const copy = (
            await expectJson<{
              character: {
                visibility: string;
                tags: string[];
                clonedFromId: string | null;
                profile: { intimatePreference?: IntimateProfile | null };
              };
            }>(
              await getCharacterRoute(apiRequest(`/api/characters/${cloneId}`), routeCtx({ id: cloneId })),
            )
          ).character;
          expect(copy.visibility).toBe("private");
          expect(copy.tags).toContain("origin");
          expect(copy.clonedFromId).toBe(srcId);
          expect(copy.profile.intimatePreference).toEqual(activityPreference);

          // Owner deletes the source; the cross-owner clone must survive intact.
          await withAuthUser(authState, owner, async () => {
            expect(
              (await deleteCharacterRoute(apiRequest(`/api/characters/${srcId}`), routeCtx({ id: srcId }))).status,
            ).toBe(200);
          });
          expect(
            (await getCharacterRoute(apiRequest(`/api/characters/${cloneId}`), routeCtx({ id: cloneId }))).status,
          ).toBe(200);
        });
      } finally {
        if (cloneId) {
          await withAuthUser(authState, asOther, () =>
            deleteCharacterRoute(apiRequest(`/api/characters/${cloneId}`), routeCtx({ id: cloneId })),
          );
        }
        await purgeOwnerRows([other.id]);
      }
    });

    it("keeps resource kind, public-copy and private-denial behavior for each other clone route", async () => {
      const ownerId = authState.user.id;
      const other = await seedTestUser("routes-int-other-clones");
      const cases = [
        { path: "items", label: "item", route: cloneItemRoute, table: items },
        { path: "locations", label: "location", route: cloneLocationRoute, table: locations },
        { path: "social-cards", label: "social card", route: cloneSocialCardRoute, table: socialCards },
      ] as const;
      try {
        for (const { path, label, route, table } of cases) {
          const name = `Clone seam ${label}`;
          const [source] = table === items
            ? await db().insert(items).values({ ownerId, name, kind: "object" }).returning({ id: items.id })
            : await db().insert(table).values({ ownerId, name }).returning({ id: table.id });
          if (!source) throw new Error(`failed to seed ${label}`);
          const clone = () => route(
            apiRequest(`/api/${path}/${source.id}/clone`, { body: {} }),
            routeCtx({ id: source.id }),
          );
          await withAuthUser(authState, other, async () => {
            const denied = await expectApiError(await clone(), 404, "not_found");
            expect(denied.message).toBe(`${label} not found`);
          });

          await db().update(table).set({ visibility: "public" }).where(eq(table.id, source.id));
          const copy = await withAuthUser(authState, other, async () =>
            expectJson<{ id: string }>(await clone(), 201),
          );
          const [row] = await db().select({
            ownerId: table.ownerId,
            visibility: table.visibility,
            clonedFromId: table.clonedFromId,
            name: table.name,
          }).from(table).where(eq(table.id, copy.id));
          expect(row).toEqual({ ownerId: other.id, visibility: "private", clonedFromId: source.id, name });
        }
      } finally {
        await purgeOwnerRows([other.id]);
      }
    });

    it("refuses an oversized stored schedule before copying the character or its images", async () => {
      const ownerId = authState.user.id;
      const [source] = await db()
        .insert(characters)
        .values({
          ownerId,
          name: "Oversized Clone Source",
          profile: {
            schedule: Array.from({ length: 65 }, (_, index) => ({
              startMinute: index,
              endMinute: index + 1,
              locationName: "home",
              activity: `routine ${index}`,
            })),
          },
        })
        .returning({ id: characters.id });
      if (!source) throw new Error("failed to seed oversized clone source");
      const [portrait] = await db()
        .insert(images)
        .values(canonicalImageRow({ ownerId, kind: "avatar" as const, entityKind: "character" as const, entityId: source.id }))
        .returning({ id: images.id });
      if (!portrait) throw new Error("failed to seed clone source portrait");
      const saved = await saveOwnedImageBuffer(portrait.id, ownerId, await testPngBuffer());
      if (saved?.status !== "ready") throw new Error("failed to store clone source portrait bytes");

      const charactersBefore = await db().select({ id: characters.id }).from(characters).where(eq(characters.ownerId, ownerId));
      const imagesBefore = await db().select({ id: images.id }).from(images).where(eq(images.ownerId, ownerId));
      const response = await cloneCharacterRoute(
        apiRequest(`/api/characters/${source.id}/clone`, { body: {} }),
        routeCtx({ id: source.id }),
      );

      expect(response.status).toBe(409);
      expect(await db().select({ id: characters.id }).from(characters).where(eq(characters.ownerId, ownerId))).toEqual(charactersBefore);
      expect(await db().select({ id: images.id }).from(images).where(eq(images.ownerId, ownerId))).toEqual(imagesBefore);
    });

    it("chat images filed under a public character stay their owner's, with or without their chat (#436)", async () => {
      const owner = authState.user;
      const charId = (
        await expectJson<{ character: { id: string } }>(
          await createCharacterRoute(apiRequest("/api/characters", { body: { name: "Published Lead" } }), noParams),
        )
      ).character.id;
      await patchCharacterRoute(
        apiRequest(`/api/characters/${charId}`, { method: "PATCH", body: { visibility: "public" } }),
        routeCtx({ id: charId }),
      );
      const [liveChat] = await db().insert(characterChats).values({ ownerId: owner.id }).returning({ id: characterChats.id });
      const [goneChat] = await db().insert(characterChats).values({ ownerId: owner.id }).returning({ id: characterChats.id });
      if (!liveChat || !goneChat) throw new Error("failed to insert chats");

      /** A ready row with real bytes, filed against the public character. */
      const seedReady = async (values: Pick<ImageRow, "kind"> & Partial<Pick<ImageRow, "chatId" | "meta">>) => {
        const [row] = await db()
          .insert(images)
          .values(canonicalImageRow({ ownerId: owner.id, entityKind: "character" as const, entityId: charId, ...values }))
          .returning({ id: images.id });
        if (!row) throw new Error("failed to insert image");
        const saved = await saveOwnedImageBuffer(row.id, owner.id, await testPngBuffer());
        if (saved?.status !== "ready") throw new Error("failed to store image bytes");
        return row.id;
      };
      // Authored art — the public widening exists for these.
      const portrait = await seedReady({ kind: "avatar" });
      const variant = await seedReady({ kind: "portrait_variant" });
      // Chat content, filed under the primary exactly as the scene queue files it.
      const liveScene = await seedReady({ kind: "scene", chatId: liveChat.id });
      const selfie = await seedReady({ kind: "scene", chatId: liveChat.id, meta: { flavor: "selfie" } });
      const chatLook = await seedReady({ kind: "chat_look", chatId: liveChat.id });
      const detachedScene = await seedReady({ kind: "scene", chatId: goneChat.id });
      // An internal render input: dropped by every clone, the owner's own included.
      const hiddenCrop = await seedReady({ kind: "identity_face_crop" });
      // Deleting the chat SET NULLs `chat_id` and the scene survives detached: the
      // privacy rule cannot depend on the link it just lost.
      await db().delete(characterChats).where(eq(characterChats.id, goneChat.id));
      const [detached] = await db().select({ chatId: images.chatId }).from(images).where(eq(images.id, detachedScene)).limit(1);
      expect(detached?.chatId).toBeNull();

      const authored = [portrait, variant];
      const chatOwned = [liveScene, selfie, chatLook, detachedScene];
      const readFile = (id: string) => imageFileRoute(apiRequest(`/api/images/${id}/file`), routeCtx({ id }));
      const stripIds = async () =>
        (
          await expectJson<{ portraits: { id: string }[] }>(
            await getCharacterRoute(apiRequest(`/api/characters/${charId}`), routeCtx({ id: charId })),
          )
        ).portraits.map((image) => image.id);

      // The owner keeps every one of them — strip and file — and the chat images
      // never get a shared-cacheable policy, even for their owner.
      expect(await stripIds()).toEqual(expect.arrayContaining([...authored, ...chatOwned]));
      for (const id of chatOwned) {
        const file = await readFile(id);
        expect(file.status).toBe(200);
        expect(file.headers.get("cache-control")).toMatch(/^private,/);
      }
      for (const id of authored) {
        const file = await readFile(id);
        expect(file.status).toBe(200);
        expect(file.headers.get("cache-control")).toMatch(/^public,/);
      }

      const other = await seedTestUser("routes-int-chat-private");
      const asOther = { id: other.id, email: other.email };
      let cloneId = "";
      try {
        await withAuthUser(authState, asOther, async () => {
          // Preview: the authored art is listed, the chat images are not.
          const foreignStrip = await stripIds();
          expect(foreignStrip).toEqual(expect.arrayContaining(authored));
          for (const id of chatOwned) expect(foreignStrip).not.toContain(id);
          // File: authored art still serves publicly; chat images are not-found.
          for (const id of authored) {
            const file = await readFile(id);
            expect(file.status).toBe(200);
            expect(file.headers.get("cache-control")).toMatch(/^public,/);
          }
          for (const id of chatOwned) expect((await readFile(id)).status).toBe(404);
          // Clone: the authored art travels, the chat images stay behind.
          cloneId = (
            await expectJson<{ id: string }>(
              await cloneCharacterRoute(apiRequest(`/api/characters/${charId}/clone`, { body: {} }), routeCtx({ id: charId })),
              201,
            )
          ).id;
        });
        const copied = await db()
          .select({ sourceImageId: images.sourceImageId })
          .from(images)
          .where(and(eq(images.ownerId, other.id), eq(images.entityId, cloneId)));
        expect(copied.map((row) => row.sourceImageId).sort()).toEqual([...authored].sort());
      } finally {
        await purgeOwnerRows([other.id]);
      }

      // The owner's OWN clone, through the same route, shares nothing with anyone:
      // it keeps their chat images (live, selfie, look, detached) beside the
      // authored art, drops only the hidden kind, and every copy keeps its source's
      // kind — so a copied scene stays owner-only if the copy is published. The
      // suite's owner purge takes the copy.
      const selfCloneId = (
        await expectJson<{ id: string }>(
          await cloneCharacterRoute(apiRequest(`/api/characters/${charId}/clone`, { body: {} }), routeCtx({ id: charId })),
          201,
        )
      ).id;
      const selfCopied = await db()
        .select({ sourceImageId: images.sourceImageId, kind: images.kind })
        .from(images)
        .where(and(eq(images.ownerId, owner.id), eq(images.entityId, selfCloneId)));
      expect(selfCopied.map((row) => row.sourceImageId).sort()).toEqual([...authored, ...chatOwned].sort());
      expect(selfCopied.map((row) => row.sourceImageId)).not.toContain(hiddenCrop);
      const sourceKinds = await db()
        .select({ id: images.id, kind: images.kind })
        .from(images)
        .where(inArray(images.id, [...authored, ...chatOwned]));
      const kindOf = new Map(sourceKinds.map((row) => [row.id, row.kind]));
      for (const copy of selfCopied) expect(copy.kind).toBe(kindOf.get(copy.sourceImageId ?? ""));

      await deleteCharacterRoute(apiRequest(`/api/characters/${charId}`), routeCtx({ id: charId }));
    });
  });

  describe.skipIf(!ready)("library list facets, sort & scope", () => {
    it("character list carries speciesId/gender and honors ?sort=name", async () => {
      const mk = async (name: string) =>
        (
          await expectJson<{ character: { id: string } }>(
            await createCharacterRoute(apiRequest("/api/characters", { body: { name, tags: ["facet-sort"] } }), noParams),
          )
        ).character.id;
      // Created in reverse-alphabetical order so updated-recency and name order disagree.
      const aaId = await mk("Aa Facet Muse");
      const zzId = await mk("Zz Facet Muse");

      const byRecency = (
        await expectJson<{ characters: { id: string; speciesId: string | null; gender: string | null }[] }>(
          await listCharactersRoute(apiRequest("/api/characters", { query: { tag: "facet-sort" } }), noParams),
        )
      ).characters;
      expect(byRecency.map((c) => c.id)).toEqual([zzId, aaId]);
      const aa = byRecency.find((c) => c.id === aaId);
      // A blank-created character carries the registry defaults (human, female).
      expect(aa?.speciesId).toBe("human");
      expect(aa?.gender).toBe("female");

      const byName = (
        await expectJson<{ characters: { id: string }[] }>(
          await listCharactersRoute(
            apiRequest("/api/characters", { query: { tag: "facet-sort", sort: "name" } }),
            noParams,
          ),
        )
      ).characters;
      expect(byName.map((c) => c.id)).toEqual([aaId, zzId]);

      for (const id of [aaId, zzId]) await deleteCharacterRoute(apiRequest(`/api/characters/${id}`), routeCtx({ id }));
    });

    it("location list carries scale", async () => {
      const created = await expectJson<{ location: { id: string } }>(
        await createLocationRoute(
          apiRequest("/api/locations", { body: { name: "Facet Harbor", tags: ["facet-scale"] } }),
          noParams,
        ),
      );
      const locId = created.location.id;

      const listed = (
        await expectJson<{ locations: { id: string; scale: string }[] }>(
          await listLocationsRoute(apiRequest("/api/locations", { query: { tag: "facet-scale" } }), noParams),
        )
      ).locations;
      const row = listed.find((l) => l.id === locId);
      expect(row?.scale).toBe("room"); // the column default rides the list payload

      await db().delete(locations).where(eq(locations.id, locId));
    });

    it("?scope=public surfaces another owner's published rows; owned stays private", async () => {
      const charId = (
        await expectJson<{ character: { id: string } }>(
          await createCharacterRoute(
            apiRequest("/api/characters", { body: { name: "Scope Muse", tags: ["scope-test"] } }),
            noParams,
          ),
        )
      ).character.id;
      await patchCharacterRoute(
        apiRequest(`/api/characters/${charId}`, { method: "PATCH", body: { visibility: "public" } }),
        routeCtx({ id: charId }),
      );
      const itemId = (
        await expectJson<{ item: { id: string } }>(
          await createItemRoute(
            apiRequest("/api/items", { body: { name: "Scope Cloak", kind: "clothing", tags: ["scope-test"] } }),
            noParams,
          ),
        )
      ).item.id;
      await patchItemRoute(
        apiRequest(`/api/items/${itemId}`, { method: "PATCH", body: { visibility: "public" } }),
        routeCtx({ id: itemId }),
      );

      const other = await seedTestUser("routes-int-scope");
      try {
        await withAuthUser(authState, { id: other.id, email: other.email }, async () => {
          const pubChars = (
            await expectJson<{ characters: { id: string }[] }>(
              await listCharactersRoute(
                apiRequest("/api/characters", { query: { tag: "scope-test", scope: "public" } }),
                noParams,
              ),
            )
          ).characters;
          expect(pubChars.map((c) => c.id)).toContain(charId);
          const ownChars = (
            await expectJson<{ characters: unknown[] }>(
              await listCharactersRoute(apiRequest("/api/characters", { query: { tag: "scope-test" } }), noParams),
            )
          ).characters;
          expect(ownChars).toEqual([]);
          const pubItems = await listItemRows({ tag: "scope-test", scope: "all" });
          expect(pubItems.map((i) => i.id)).toContain(itemId);
          expect(await listItemRows({ tag: "scope-test" })).toEqual([]);
        });
      } finally {
        await purgeOwnerRows([other.id]);
      }
      await deleteCharacterRoute(apiRequest(`/api/characters/${charId}`), routeCtx({ id: charId }));
      await db().delete(items).where(eq(items.id, itemId));
    });
  });
}
