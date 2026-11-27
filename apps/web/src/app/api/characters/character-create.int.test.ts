import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { AttributeValue, CharacterProfile } from "@/contracts";
import { characters, db } from "@/server/db";
import { blankCreatedCharacterContent, resetRateLimits } from "@/server/api";

const authState = vi.hoisted(() => ({
  user: { id: "", email: "", name: "Character create", role: "admin" as const },
}));
vi.mock("@/server/auth", async () => (await import("@/server/test-support")).routeAuthModule(authState));

import {
  apiRequest,
  bindAuthUser,
  endTestPool,
  expectJson,
  probeIntegrationDb,
  purgeOwnerRows,
  routeCtx,
  seedTestUser,
} from "@/server/test-support";
import { POST } from "./route";
import { GET, PATCH } from "./[id]/route";

const ready = await probeIntegrationDb("character-create.int.test", "characters");

beforeAll(async () => {
  if (!ready) return;
  bindAuthUser(authState, await seedTestUser("character-create-route", { role: "admin" }));
  resetRateLimits();
});

afterAll(async () => {
  if (ready) await purgeOwnerRows([authState.user.id]);
  await endTestPool();
});

type SavedCharacter = { id: string; profile: CharacterProfile; authoringRevision: number };

const createCharacter = async (body: unknown, prefill = false) =>
  (await expectJson<{ character: SavedCharacter }>(
    await POST(apiRequest("/api/characters", {
      body,
      ...(prefill ? { query: { prefill: "female-human" } } : {}),
    }), routeCtx()),
    201,
  )).character;

describe.skipIf(!ready)("character POST creation", () => {
  it("stores exactly the shared blank content for a blank create, at authoring revision 1", async () => {
    // A first Forge applies without review only while a character still equals
    // this content, so the create path and that check must agree through jsonb.
    const created = await expectJson<{ character: { id: string } }>(
      await POST(apiRequest("/api/characters", { method: "POST", body: { name: "New character" } }), routeCtx()),
      201,
    );
    const [row] = await db()
      .select({ profile: characters.profile, tags: characters.tags, authoringRevision: characters.authoringRevision })
      .from(characters)
      .where(eq(characters.id, created.character.id));
    const blank = blankCreatedCharacterContent();
    expect(row?.authoringRevision).toBe(1);
    expect(row?.profile).toEqual(blank.profile);
    expect(row?.tags).toEqual(blank.tags);
  });

  it("persists the manual New preset alongside existing defaults and keeps edits and clears after reopen", async () => {
    const created = await createCharacter({ name: "Untitled character q7x2" }, true);
    const path = `/api/characters/${created.id}`;
    const reopen = async () =>
      (await expectJson<{ character: SavedCharacter }>(await GET(apiRequest(path), routeCtx({ id: created.id })))).character;
    const saved = await reopen();
    const baseline = blankCreatedCharacterContent();
    expect(saved.authoringRevision).toBe(1);
    expect(saved.profile).toEqual(blankCreatedCharacterContent(true).profile);
    expect(saved.profile.intimateRegions).toEqual(baseline.profile.intimateRegions);
    expect(saved.profile.bodyFeatures).toEqual(baseline.profile.bodyFeatures);
    expect(saved.profile.attributes).toEqual(expect.arrayContaining(baseline.profile.attributes));
    expect(saved.profile.attributes).toHaveLength(baseline.profile.attributes.length + 87);

    const byId = new Map(saved.profile.attributes.map((a) => [a.id, a.value]));
    expect(byId.get("hair.color")).toBe("brown");
    // Hair arrangement has a registry fallback, not a stored blank default.
    expect(byId.has("hair.arrangement")).toBe(false);
    expect(byId.get("eyes.color")).toBe("brown");
    expect(byId.get("hair.length")).toBe("mid_back");
    expect(byId.get("face.freckles")).toBe("none");
    expect(byId.get("breasts.augmentation")).toBe("natural");
    expect(byId.has("skin.markings")).toBe(false);
    expect(byId.has("hair.style")).toBe(false);
    expect(byId.has("identity.natal_sex")).toBe(false);
    expect(byId.has("chest.hair")).toBe(false);
    expect(byId.has("penis.size")).toBe(false);

    const attributes = saved.profile.attributes
      .filter((row) => row.id !== "face.shape")
      .map((row): AttributeValue => row.id === "hair.length"
        ? { ...row, value: "short", source: "manual" }
        : row);
    await expectJson(await PATCH(
      apiRequest(path, { method: "PATCH", body: { profile: { attributes } } }),
      routeCtx({ id: created.id }),
    ));
    const reopened = await reopen();
    expect(reopened.profile.attributes).toEqual(attributes);
    expect(reopened.profile.attributes.find((row) => row.id === "hair.length")?.value).toBe("short");
    expect(reopened.profile.attributes.some((row) => row.id === "face.shape")).toBe(false);
  });

  it.each([
    { speciesId: "elf" },
    { intimateRegions: ["penis", "testicles"] },
    { bio: "An authored biography with no attributes" },
    { attributes: [{ id: "identity.gender", value: "male", source: "manual" }] },
    { attributes: [{ id: "hair.color", value: "auburn", source: "manual" }] },
  ])("does not add preset values to an authored or nonstandard profile: %j", async (profile) => {
    const body = { name: "Authored character", profile };
    const without = await createCharacter(body);
    const requested = await createCharacter(body, true);
    expect(requested.profile).toEqual(without.profile);
    expect(requested.profile.attributes.some((row) => row.id === "face.shape")).toBe(false);
  });
});
