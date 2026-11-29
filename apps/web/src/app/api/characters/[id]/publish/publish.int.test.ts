import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { emptyCharacterProfile } from "@/contracts";
import { characterAppearanceBlurbs, characters, db } from "@/server/db";

const authState = vi.hoisted(() => ({
  user: { id: "", email: "", name: "Appearance publish", role: "admin" as const },
}));
vi.mock("@/server/auth", async () => (await import("@/server/test-support")).routeAuthModule(authState));
vi.mock("@/server/authoring/appearance-blurb", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/server/authoring/appearance-blurb")>(),
  kickAppearanceBlurbs: vi.fn(),
}));

import { kickAppearanceBlurbs, runQueuedAppearanceBlurbs } from "@/server/authoring/appearance-blurb";
import { readCharacterAppearanceState } from "@/server/authoring/appearance-blurb-read";
import {
  apiRequest, bindAuthUser, endTestPool, expectApiError, expectJson,
  probeIntegrationDb, purgeOwnerRows, routeCtx, seedTestUser, withAuthUser,
} from "@/server/test-support";
import { GET, PATCH } from "../route";
import { POST } from "./route";

const ready = await probeIntegrationDb("character-publish.int.test", "character_appearance_blurbs");
let foreignId = "";
beforeAll(async () => {
  if (!ready) return;
  bindAuthUser(authState, await seedTestUser("appearance-publish", { role: "admin" }));
  foreignId = (await seedTestUser("appearance-publish-foreign", { role: "admin" })).id;
});
afterAll(async () => {
  if (ready) await purgeOwnerRows([authState.user.id, foreignId]);
  await endTestPool();
});

const profileWithEyes = (color: string) => ({
  ...emptyCharacterProfile(),
  attributes: [{ id: "eyes.color", value: color }],
});

async function subject(visibility: "private" | "public" = "private") {
  const [row] = await db().insert(characters).values({
    ownerId: authState.user.id,
    name: "Nora",
    profile: profileWithEyes("blue"),
    visibility,
  }).returning();
  if (!row) throw new Error("test character insert returned no row");
  return row;
}

const request = (id: string, revision: number) =>
  POST(apiRequest(`/api/characters/${id}/publish`, { body: { expectedAuthoringRevision: revision } }), routeCtx({ id }));
const receipts = (id: string) =>
  db().select().from(characterAppearanceBlurbs).where(eq(characterAppearanceBlurbs.characterId, id));
const select = vi.fn(async (_: unknown, choices: readonly string[]) => choices[0] ?? null);

describe.skipIf(!ready)("owner-private character Publish", () => {
  it("checks ownership and revision, queues once without awaiting the model, and keeps the artifact out of both client views", async () => {
    const row = await subject("public");
    await withAuthUser(authState, { id: foreignId }, async () => {
      await expectApiError(await request(row.id, row.authoringRevision), 404, "not_found");
    });
    await expectApiError(await request(row.id, row.authoringRevision + 1), 409, "character_conflict");
    expect(await receipts(row.id)).toEqual([]);

    const accepted = await Promise.all([request(row.id, row.authoringRevision), request(row.id, row.authoringRevision)]);
    for (const result of accepted) expect(await expectJson(result, 202)).toEqual({ accepted: true });
    expect(kickAppearanceBlurbs).toHaveBeenCalledTimes(2);
    expect(await receipts(row.id)).toMatchObject([{ status: "queued", blurb: null }]);
    expect(await readCharacterAppearanceState(authState.user.id, row.id)).toMatchObject({ blurb: null });

    select.mockClear();
    const recovered = await Promise.all([runQueuedAppearanceBlurbs({ select }), runQueuedAppearanceBlurbs({ select })]);
    expect(recovered.reduce((sum, count) => sum + count, 0)).toBe(1);
    expect(select).toHaveBeenCalledTimes(1);
    const artifact = await readCharacterAppearanceState(authState.user.id, row.id);
    if (!artifact?.blurb) throw new Error("appearance receipt did not become ready");
    expect(artifact.blurb).toContain("blue eyes");
    expect(await readCharacterAppearanceState(foreignId, row.id)).toBeNull();
    const view = () => GET(apiRequest(`/api/characters/${row.id}`, { method: "GET" }), routeCtx({ id: row.id }));
    const owned = await expectJson<{ character: { visibility: string } }>(await view());
    expect(owned.character.visibility).toBe("public");
    expect(JSON.stringify(owned)).not.toContain(artifact.fingerprint);
    await withAuthUser(authState, { id: foreignId }, async () => {
      const published = await expectJson(await view());
      expect(JSON.stringify(published)).not.toContain(artifact.blurb);
    });
  });

  it("can publish the same facts again after a job conclusively skipped provider dispatch", async () => {
    const row = await subject();
    await expectJson(await request(row.id, row.authoringRevision), 202);
    await db().update(characters).set({ profile: profileWithEyes("brown") }).where(eq(characters.id, row.id));
    select.mockClear();
    await runQueuedAppearanceBlurbs({ select });
    expect(select).not.toHaveBeenCalled();
    expect(await receipts(row.id)).toMatchObject([{ status: "failed", failure: "not_dispatched" }]);

    await db().update(characters).set({ profile: profileWithEyes("blue") }).where(eq(characters.id, row.id));
    await expectJson(await request(row.id, row.authoringRevision + 2), 202);
    expect(await receipts(row.id)).toMatchObject([{ status: "queued", failure: null }]);
    await runQueuedAppearanceBlurbs({ select });
    expect(select).toHaveBeenCalledTimes(1);
    expect(await receipts(row.id)).toMatchObject([{ status: "ready", failure: null }]);
  });

  it("leaves Save alone, refuses a late result, and does not resubmit an interrupted claim", async () => {
    const row = await subject();
    await expectJson(await PATCH(apiRequest(`/api/characters/${row.id}`, {
      method: "PATCH", body: { name: "Nora updated", expectedAuthoringRevision: row.authoringRevision },
    }), routeCtx({ id: row.id })));
    expect(await receipts(row.id)).toEqual([]);
    const newRevision = row.authoringRevision + 1;
    await expectJson(await request(row.id, newRevision), 202);
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const processing = runQueuedAppearanceBlurbs({
      select: async (_, choices) => {
        entered.resolve();
        await release.promise;
        return choices[0] ?? null;
      },
    });
    await entered.promise;
    try {
      await db().update(characters).set({ profile: profileWithEyes("brown") }).where(eq(characters.id, row.id));
    } finally {
      release.resolve();
    }
    await processing;
    expect(await receipts(row.id)).toMatchObject([{ status: "failed", failure: "stale_inputs", blurb: null }]);
    expect(await readCharacterAppearanceState(authState.user.id, row.id)).toMatchObject({ blurb: null });
    await expectJson(await request(row.id, newRevision + 1), 202);
    await db().update(characterAppearanceBlurbs)
      .set({ status: "running", startedAt: new Date(0) })
      .where(eq(characterAppearanceBlurbs.characterId, row.id));
    select.mockClear();
    expect(await runQueuedAppearanceBlurbs({ select })).toBe(0);
    expect(select).not.toHaveBeenCalled();
    expect(await receipts(row.id)).toMatchObject([
      { status: "failed", failure: "interrupted" },
      { status: "failed", failure: "interrupted" },
    ]);
    const [saved] = await db().select({ visibility: characters.visibility }).from(characters).where(eq(characters.id, row.id));
    expect(saved?.visibility).toBe("private");
  });
});
