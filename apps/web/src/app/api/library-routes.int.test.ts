import { eq, inArray } from "drizzle-orm";
import type { IntimateProfile } from "@vesper/simulation-core/contracts/intimate";
import sharp from "sharp";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { characters, db, items, jobs, locations } from "@/server/db";
import { resetRateLimits } from "@/server/api";

// Demo-mode route-handler integration suite (docs/testing.md §api): handlers
// invoked directly with mocked auth against DATABASE_URL. Self-skips when the
// database is unreachable.

const authState = vi.hoisted(() => ({
  user: { id: "", email: "", name: "Routes Int", role: "admin" as const },
  signedIn: true,
}));

vi.mock("@/server/auth", async () => {
  const auth = (await import("@/server/test-support")).routeAuthModule(authState);
  return {
    ...auth,
    getCurrentUser: async () => {
      if (!authState.signedIn) throw new auth.Unauthenticated();
      return authState.user;
    },
  };
});

vi.mock("@/server/ai", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/server/ai")>();
  return { ...actual, isDemoMode: vi.fn(actual.isDemoMode), replicateClient: vi.fn(actual.replicateClient) };
});
const civitaiTokenFixture = vi.hoisted(() => ({ value: null as string | null }));

vi.mock("@/server/images/lora-credentials", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/server/images/lora-credentials")>();
  return { ...actual, civitaiApiToken: () => civitaiTokenFixture.value ?? actual.civitaiApiToken() };
});

import {
  apiRequest,
  bindAuthUser,
  endTestPool,
  expectApiError,
  expectJson,
  probeIntegrationDb,
  purgeOwnerRows,
  routeCtx,
  seedTestUser,
  withAuthUser,
  withTempDataRoot,
  type TempDataRoot,
} from "@/server/test-support";
import { GET as listCharactersRoute, POST as createCharacterRoute } from "./characters/route";
import { GET as getCharacterRoute, PATCH as patchCharacterRoute } from "./characters/[id]/route";
import { POST as forgeCharacterRoute } from "./characters/forge/route";
import { POST as createLocationRoute } from "./locations/route";
import { PATCH as patchLocationRoute } from "./locations/[id]/route";
import { GET as listItemsRoute, POST as createItemRoute } from "./items/route";
import { PATCH as patchItemRoute } from "./items/[id]/route";
import { GET as listPersonasRoute, POST as createPersonaRoute } from "./personas/route";
import { DELETE as deletePersonaRoute, GET as getPersonaRoute, PATCH as patchPersonaRoute } from "./personas/[id]/route";
import { GET as devMeRoute } from "./dev/me/route";
import { registerLibraryVisibilityCases } from "./test-support/library-routes/visibility-cases";
import { registerLibraryMediaCases } from "./test-support/library-routes/media-cases";
import { registerPortraitStudioCases } from "./test-support/library-routes/portrait-studio-cases";

// Case registrars stay under this entrypoint so the hoisted mocks, database
// probe, authenticated fixture and cleanup still belong to one Vitest file.
const ready = await probeIntegrationDb("library-routes.int.test", "characters");
const noParams = routeCtx();
let dataRoot: TempDataRoot | undefined;

/** The `?kind` / `?ids` item list, shared by the filter and result-cap cases. */
async function listItemRows(query: Record<string, string> = {}): Promise<{ id: string; kind: string }[]> {
  const body = await expectJson<{ items: { id: string; kind: string }[] }>(
    await listItemsRoute(apiRequest("/api/items", { query }), noParams),
  );
  return body.items;
}

async function waitForJob(jobId: string, timeoutMs = 10_000): Promise<typeof jobs.$inferSelect> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const [row] = await db().select().from(jobs).where(eq(jobs.id, jobId)).limit(1);
    if (row && row.status !== "running" && row.status !== "queued") return row;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error(`job ${jobId} did not settle in ${timeoutMs}ms`);
}

beforeAll(async () => {
  if (!ready) return;
  dataRoot = await withTempDataRoot("vesper-api-int");
  bindAuthUser(authState, await seedTestUser("routes-int", { role: "admin" }));
  resetRateLimits();
});

afterAll(async () => {
  await dataRoot?.cleanup();
  // Owner-scoped teardown reaches this suite's jobs too — every route here hands
  // `startJob` an `ownerId`. The old sweep deleted `jobs` by wall-clock start
  // time, which would also take rows belonging to any other suite running
  // against the same database.
  if (ready) await purgeOwnerRows([authState.user.id]);
  await endTestPool();
});

let characterId = "";
let locationId = "";
let clothingItemId = "";
let personaId = "";
const activityPreference: IntimateProfile = { interest: "foot-fetish", privateOnly: true };

describe.skipIf(!ready)("characters CRUD + search", () => {
  it("creates a character and lists it via ?q and ?tag", async () => {
    const created = await expectJson<{ character: { id: string } }>(
      await createCharacterRoute(
        apiRequest("/api/characters", {
          body: {
            name: "Mireille Voss",
            tags: ["harbor", "stoic"],
            profile: { bio: "A weary harbor-master.", personality: "dry humor", aliases: ["Captain Voss"] },
          },
        }),
        noParams,
      ),
      201,
    );
    characterId = created.character.id;

    const byName = await expectJson<{ characters: unknown[] }>(
      await listCharactersRoute(apiRequest("/api/characters", { query: { q: "mireille" } }), noParams),
    );
    expect(byName.characters.length).toBe(1);
    const byTag = await expectJson<{ characters: { id: string }[] }>(
      await listCharactersRoute(apiRequest("/api/characters", { query: { tag: "harbor" } }), noParams),
    );
    expect(byTag.characters.map((c) => c.id)).toContain(characterId);
    const miss = await expectJson<{ characters: unknown[] }>(
      await listCharactersRoute(apiRequest("/api/characters", { query: { q: "zzz-nonexistent" } }), noParams),
    );
    expect(miss.characters).toEqual([]);
  });

  it("rejects an invalid create body with the envelope", async () => {
    await expectApiError(
      await createCharacterRoute(apiRequest("/api/characters", { body: { name: "" } }), noParams),
      400,
      "invalid_body",
    );
  });

  it("materializes suggested outfit items on save, reusing by name", async () => {
    const suggestion = {
      kind: "clothing",
      name: "Storm Slicker",
      description: "Oiled canvas coat.",
      coverage: ["torso", "arms"],
      layer: 3,
    };
    // Materialized ids land in the DEFAULT preset (outfits[0]).
    type PresetProfile = { profile: { outfits: { id: string; items: string[] }[] } };
    const created = await expectJson<{ character: PresetProfile; diagnostics: { code: string }[] }>(
      await createCharacterRoute(
        apiRequest("/api/characters", {
          body: {
            name: "Suggestion Tester",
            suggestedItems: [suggestion, { kind: "clothing", name: "Odd Hat", coverage: ["head", "not-a-location"] }],
          },
        }),
        noParams,
      ),
      201,
    );
    const outfit = created.character.profile.outfits[0]?.items ?? [];
    expect(outfit.length).toBe(2);

    const [slicker] = await db().select().from(items).where(eq(items.id, outfit[0]!)).limit(1);
    expect(slicker?.name).toBe("Storm Slicker");
    expect(slicker?.tags).toContain("suggested");
    // invalid coverage id degrades to the valid subset, with a diagnostic
    expect(created.diagnostics.map((d) => d.code)).toContain("api.library.suggested_item.coverage_dropped");
    const [hat] = await db().select().from(items).where(eq(items.id, outfit[1]!)).limit(1);
    expect((hat?.definition as { coverage: string[] }).coverage).toEqual(["head"]);

    // a second save with the same suggestion reuses the existing item
    const again = await expectJson<{ character: PresetProfile }>(
      await createCharacterRoute(
        apiRequest("/api/characters", { body: { name: "Suggestion Tester II", suggestedItems: [suggestion] } }),
        noParams,
      ),
      201,
    );
    expect(again.character.profile.outfits[0]?.items).toEqual([outfit[0]]);
  });

  it("PATCH materializes suggested outfit items drafted in the sheet editor", async () => {
    // The in-sheet Forge / per-tab Re-draft draft suggestions on an EXISTING
    // character; the edit page's Save is a PATCH, so it must materialize them on
    // the same terms as create — otherwise the rows can only ever be discarded.
    type PresetProfile = { profile: { outfits: { id: string; items: string[] }[] } };
    const patched = await expectJson<{ character: PresetProfile; diagnostics: { code: string }[] }>(
      await patchCharacterRoute(
        apiRequest(`/api/characters/${characterId}`, {
          method: "PATCH",
          body: {
            profile: { bio: "Re-drafted bio." },
            suggestedItems: [
              { kind: "clothing", name: "Harbor Peacoat", description: "Navy wool.", coverage: ["torso", "arms"], layer: 3 },
            ],
          },
        }),
        routeCtx({ id: characterId }),
      ),
      200,
    );
    const outfit = patched.character.profile.outfits[0]?.items ?? [];
    expect(outfit.length).toBe(1);
    const [coat] = await db().select().from(items).where(eq(items.id, outfit[0]!)).limit(1);
    expect(coat?.name).toBe("Harbor Peacoat");
    expect(coat?.tags).toContain("suggested");

    // A re-send (an edit landed mid-save, so the client kept the rows) reuses the
    // item by name and the outfit stays deduped — never a second peacoat.
    const again = await expectJson<{ character: PresetProfile }>(
      await patchCharacterRoute(
        apiRequest(`/api/characters/${characterId}`, {
          method: "PATCH",
          body: { suggestedItems: [{ kind: "clothing", name: "Harbor Peacoat", coverage: ["torso"] }] },
        }),
        routeCtx({ id: characterId }),
      ),
      200,
    );
    expect(again.character.profile.outfits[0]?.items).toEqual(outfit);
  });

  it("PATCH persists exact schedule windows without clobbering unsent profile fields", async () => {
    const schedule = [{
      startMinute: 555, endMinute: 750, activity: "Harbor shift", locationName: "Dockside",
      days: [1, 3], kind: "work", outfitPresetId: "harbor-uniform",
    }];
    const url = `/api/characters/${characterId}`;
    const ctx = routeCtx({ id: characterId });
    const patched = await expectJson<{ character: { profile: { bio: string; personality: string; aliases: string[] } } }>(
      await patchCharacterRoute(
        apiRequest(url, { method: "PATCH", body: { profile: { bio: "Updated bio.", schedule } } }),
        ctx,
      ),
      200,
    );
    const profile = patched.character.profile;
    expect(profile.bio).toBe("Updated bio.");
    expect(profile.personality).toBe("dry humor");
    expect(profile.aliases).toEqual(["Captain Voss"]);
    const reloaded = await expectJson<{ character: { profile: { schedule: unknown[] } } }>(
      await getCharacterRoute(apiRequest(url), ctx),
    );
    expect(reloaded.character.profile.schedule).toEqual(schedule);
  });

  it("materializes the persisted-baseline foot facts on every create, and re-materializes on PATCH", async () => {
    type AttrProfile = { profile: { attributes: { id: string; value: unknown; sourceId?: string }[] } };
    // A NON-blank profile (authored attributes) still grounds the baseline —
    // the old blank-only seeding deliberately skipped this shape.
    const created = await expectJson<{ character: { id: string } & AttrProfile }>(
      await createCharacterRoute(
        apiRequest("/api/characters", {
          body: {
            name: "Baseline Feet",
            profile: {
              attributes: [
                { id: "hair.color", value: "black", source: "creation" },
                { id: "feet.nails", value: "painted", source: "manual" },
              ],
            },
          },
        }),
        noParams,
      ),
      201,
    );
    const attributes = created.character.profile.attributes;
    // The authored custom value survives creation untouched.
    expect(attributes.find((a) => a.id === "feet.nails")).toMatchObject({ value: "painted", source: "manual" });
    for (const id of ["feet.size", "feet.arch", "feet.toes"]) {
      expect(attributes.find((a) => a.id === id)?.sourceId).toBe("registry-default:feet:v1");
    }
    expect(attributes.map((a) => a.id)).not.toContain("feet.smell");

    // A PATCH that drops a baseline fact gets it re-materialized: players may
    // change the value, but the tracked fact has no blank state.
    const withoutArch = attributes.filter((a) => a.id !== "feet.arch");
    const patched = await expectJson<{ character: AttrProfile }>(
      await patchCharacterRoute(
        apiRequest(`/api/characters/${created.character.id}`, {
          method: "PATCH",
          body: { profile: { attributes: withoutArch } },
        }),
        routeCtx({ id: created.character.id }),
      ),
      200,
    );
    const healed = patched.character.profile.attributes;
    expect(healed.find((a) => a.id === "feet.arch")?.sourceId).toBe("registry-default:feet:v1");
    expect(healed.find((a) => a.id === "feet.nails")?.value).toBe("painted");
  });

  it("404s for a character owned by someone else", async () => {
    const other = await seedTestUser("routes-int-other");
    try {
      await withAuthUser(authState, { id: other.id, email: other.email }, async () => {
        await expectApiError(
          await getCharacterRoute(apiRequest(`/api/characters/${characterId}`), routeCtx({ id: characterId })),
          404,
        );
      });
    } finally {
      await purgeOwnerRows([other.id]);
    }
  });
});

registerLibraryVisibilityCases({ ready, authState, noParams, activityPreference, listItemRows });

describe.skipIf(!ready)("locations and items", () => {
  it("creates a location", async () => {
    const created = await expectJson<{ location: { id: string } }>(
      await createLocationRoute(
        apiRequest("/api/locations", {
          body: {
            name: "Harbor Office",
            description: "Cramped, salt-stained.",
            ambient: { scent: "tar and kelp" },
            tags: ["harbor"],
          },
        }),
        noParams,
      ),
      201,
    );
    locationId = created.location.id;
  });

  it("creates a clothing item and rejects unknown coverage ids", async () => {
    await expectApiError(
      await createItemRoute(
        apiRequest("/api/items", {
          body: { name: "Oilskin Coat", kind: "clothing", definition: { coverage: ["torso_dorsal_fin"], layer: 3 } },
        }),
        noParams,
      ),
      400,
      "invalid_coverage",
    );

    const good = await expectJson<{ item: { id: string } }>(
      await createItemRoute(
        apiRequest("/api/items", {
          body: {
            name: "Oilskin Coat",
            kind: "clothing",
            description: "Heavy, weatherproof.",
            definition: { coverage: ["neck"], layer: 3 },
          },
        }),
        noParams,
      ),
      201,
    );
    clothingItemId = good.item.id;
  });

  it("filters the item list by ?kind, ignoring an unknown kind", async () => {
    const obj = await expectJson<{ item: { id: string } }>(
      await createItemRoute(apiRequest("/api/items", { body: { name: "Brass Lantern", kind: "object" } }), noParams),
      201,
    );
    const objectItemId = obj.item.id;

    // ?kind=clothing returns only the coat, never the object.
    const clothing = await listItemRows({ kind: "clothing" });
    expect(clothing.every((i) => i.kind === "clothing")).toBe(true);
    expect(clothing.map((i) => i.id)).toContain(clothingItemId);
    expect(clothing.map((i) => i.id)).not.toContain(objectItemId);

    // No kind → both kinds present; an unknown kind degrades to no filter.
    const all = await listItemRows();
    expect(all.map((i) => i.id)).toEqual(expect.arrayContaining([clothingItemId, objectItemId]));
    const bogus = await listItemRows({ kind: "weapon" });
    expect(bogus.map((i) => i.id)).toEqual(expect.arrayContaining([clothingItemId, objectItemId]));
  });

  it("applies the result cap per-kind and resolves ids past the cap (defaultOutfit regression)", async () => {
    const ownerId = authState.user.id;
    // Flood the library with >LIST_LIMIT (100) NEWER items of another kind. Pre-fix,
    // the global cap (order by updated_at desc) filled with these and pushed the
    // older clothing — like a character's defaultOutfit — out of the clothing list,
    // making it render as "not in library" though it was never deleted.
    const flood = Array.from({ length: 105 }, (_, i) => ({ ownerId, kind: "object" as const, name: `Flood Object ${i}` }));
    const inserted = await db().insert(items).values(flood).returning({ id: items.id });
    try {
      // The per-kind cap keeps the (older) coat in the clothing list.
      const clothing = await listItemRows({ kind: "clothing" });
      expect(clothing.every((i) => i.kind === "clothing")).toBe(true);
      expect(clothing.map((i) => i.id)).toContain(clothingItemId);
      // ?ids resolves a specific reference (outfit item) regardless of the cap.
      const byIds = await listItemRows({ ids: clothingItemId });
      expect(byIds.map((i) => i.id)).toEqual([clothingItemId]);
      // empty ids → empty (must not fall through to the unfiltered list).
      expect(await listItemRows({ ids: "" })).toEqual([]);
    } finally {
      await db().delete(items).where(inArray(items.id, inserted.map((r) => r.id)));
    }
  });

  it("404s cross-user PATCH for character, location and item without modifying rows", async () => {
    const other = await seedTestUser("routes-int-patcher");
    try {
      await withAuthUser(authState, { id: other.id, email: other.email }, async () => {
        await expectApiError(
          await patchCharacterRoute(
            apiRequest(`/api/characters/${characterId}`, { method: "PATCH", body: { name: "Hijacked" } }),
            routeCtx({ id: characterId }),
          ),
          404,
        );
        await expectApiError(
          await patchLocationRoute(
            apiRequest(`/api/locations/${locationId}`, { method: "PATCH", body: { name: "Hijacked" } }),
            routeCtx({ id: locationId }),
          ),
          404,
        );
        await expectApiError(
          await patchItemRoute(
            apiRequest(`/api/items/${clothingItemId}`, { method: "PATCH", body: { name: "Hijacked" } }),
            routeCtx({ id: clothingItemId }),
          ),
          404,
        );
      });
    } finally {
      await purgeOwnerRows([other.id]);
    }
    // The UPDATE itself is owner-scoped (defense-in-depth), so nothing changed.
    const [charRow] = await db().select().from(characters).where(eq(characters.id, characterId)).limit(1);
    expect(charRow?.name).toBe("Mireille Voss");
    const [locRow] = await db().select().from(locations).where(eq(locations.id, locationId)).limit(1);
    expect(locRow?.name).toBe("Harbor Office");
    const [itemRow] = await db().select().from(items).where(eq(items.id, clothingItemId)).limit(1);
    expect(itemRow?.name).toBe("Oilskin Coat");
  });
});

// The avatar/portrait cases reuse the character created by the CRUD suite.
registerLibraryMediaCases({ ready, authState, noParams, getCharacterId: () => characterId, waitForJob });

describe.skipIf(!ready)("forge endpoints (demo mode) and rate limiting", () => {
  it("drafts a character without saving", async () => {
    resetRateLimits();
    const owned = () => db().select({ id: characters.id }).from(characters).where(eq(characters.ownerId, authState.user.id));
    const before = await owned();
    const body = await expectJson<{ draft: { name: string; profile: { bio: string } }; diagnostics: unknown }>(
      await forgeCharacterRoute(
        apiRequest("/api/characters/forge", { body: { prompt: "a weary harbor-master in her forties" } }),
        noParams,
      ),
      200,
    );
    expect(body.draft.name.length).toBeGreaterThan(0);
    expect(Array.isArray(body.diagnostics)).toBe(true);
    expect((await owned()).length).toBe(before.length); // drafts never save
  });
});

describe.skipIf(!ready)("dev identity", () => {
  it("dev/me returns the resolved user", async () => {
    const me = await expectJson<{ user: { id: string } }>(await devMeRoute(apiRequest("/api/dev/me"), noParams));
    expect(me.user.id).toBe(authState.user.id);
  });

  it("dev/me 404s in production (the dev-route gate)", async () => {
    const prev = process.env.NODE_ENV;
    // NODE_ENV is read-only in the Next types; assign through a cast for the test.
    (process.env as Record<string, string | undefined>).NODE_ENV = "production";
    try {
      const gated = await devMeRoute(apiRequest("/api/dev/me"), noParams);
      expect(gated.status).toBe(404);
    } finally {
      (process.env as Record<string, string | undefined>).NODE_ENV = prev;
    }
  });
});

describe.skipIf(!ready)("activity preference persistence", () => {
  it.each([
    {
      kind: "character", collection: "/api/characters",
      create: createCharacterRoute, patch: patchCharacterRoute, get: getCharacterRoute,
    },
    {
      kind: "persona", collection: "/api/personas",
      create: createPersonaRoute, patch: patchPersonaRoute, get: getPersonaRoute,
    },
  ] as const)("saves and clears a $kind preference without losing unrelated fields", async ({ kind, collection, create, patch, get }) => {
    type EntityResponse = Record<typeof kind, {
      id: string;
      profile: { age?: string; bio: string; intimatePreference?: IntimateProfile | null };
    }>;
    const name = "Preference tester";
    const age = "34";
    const identity = kind === "persona" ? { name, title: name } : { name };
    const created = await expectJson<EntityResponse>(
      await create(apiRequest(collection, { body: { ...identity, profile: { age } } }), noParams),
      201,
    );
    expect(created[kind].profile).not.toHaveProperty("intimatePreference");
    const id = created[kind].id;
    const url = `${collection}/${id}`;
    const ctx = routeCtx({ id });
    const save = async (profile: Partial<EntityResponse[typeof kind]["profile"]>) => {
      const response = await patch(apiRequest(url, { method: "PATCH", body: { profile } }), ctx);
      expect(response.status).toBe(200);
    };
    const reload = async () => {
      const response = await expectJson<EntityResponse>(await get(apiRequest(url), ctx), 200);
      return response[kind].profile;
    };

    await save({ intimatePreference: activityPreference });
    expect((await reload()).intimatePreference).toEqual(activityPreference);

    const bio = "Restores clocks.";
    await save({ bio });
    expect(await reload()).toMatchObject({ age, bio, intimatePreference: activityPreference });

    await save({ intimatePreference: null });
    expect(await reload()).toMatchObject({ age, bio, intimatePreference: null });
  });
});

describe.skipIf(!ready)("personas CRUD", () => {
  it("creates a persona and lists it", async () => {
    const created = await expectJson<{ persona: { id: string } }>(
      await createPersonaRoute(
        apiRequest("/api/personas", {
          body: {
            title: "Brian, 22",
            name: "Brian",
            tags: ["young"],
            profile: { bio: "A quiet man who fixes things.", intimateRegions: ["penis"] },
          },
        }),
        noParams,
      ),
      201,
    );
    personaId = created.persona.id;

    const rows = (
      await expectJson<{ personas: { id: string; title: string; name: string }[] }>(
        await listPersonasRoute(apiRequest("/api/personas"), noParams),
      )
    ).personas;
    expect(rows.map((r) => r.id)).toContain(personaId);
    expect(rows.find((r) => r.id === personaId)?.title).toBe("Brian, 22");
  });

  // The whole reason `title` exists: `name` must be free to repeat across personas.
  it("allows a duplicate name under a different title", async () => {
    const res = await createPersonaRoute(
      apiRequest("/api/personas", { body: { title: "Brian, 40", name: "Brian" } }),
      noParams,
    );
    expect(res.status).toBe(201);
  });

  it("rejects a duplicate title with a typed 409, not a raw unique-violation 500", async () => {
    await expectApiError(
      await createPersonaRoute(
        apiRequest("/api/personas", { body: { title: "Brian, 22", name: "Someone Else" } }),
        noParams,
      ),
      409,
      "title_conflict",
    );
  });

  it("merges a partial profile PATCH instead of replacing it", async () => {
    // Seed a wardrobe, then PATCH only `attributes` — the outfits must survive.
    const seeded = await patchPersonaRoute(
      apiRequest("/api/personas/x", {
        method: "PATCH",
        body: { profile: { outfits: [{ id: "everyday", name: "Everyday", items: ["shirt"] }] } },
      }),
      routeCtx({ id: personaId }),
    );
    expect(seeded.status).toBe(200);

    const patched = await expectJson<{ persona: { profile: Record<string, unknown> } }>(
      await patchPersonaRoute(
        apiRequest("/api/personas/x", {
          method: "PATCH",
          body: { profile: { attributes: [{ id: "skin.tone", value: "tan", source: "manual" }] } },
        }),
        routeCtx({ id: personaId }),
      ),
      200,
    );
    const profile = patched.persona.profile;
    const attributes = profile.attributes as { id: string; value: unknown; sourceId?: string }[];
    // The sent value survives, and the persisted-baseline foot facts are
    // re-materialized around it (they have no blank state on a stored body).
    expect(attributes.find((a) => a.id === "skin.tone")?.value).toBe("tan");
    for (const id of ["feet.size", "feet.arch", "feet.nails", "feet.toes"]) {
      expect(attributes.map((a) => a.id)).toContain(id);
    }
    expect(attributes.find((a) => a.id === "feet.arch")?.sourceId).toBe("registry-default:feet:v1");
    // The invariant partialWithoutDefaults exists to protect: unsent fields keep their value.
    expect(profile.outfits).toHaveLength(1);
    expect(profile.bio).toBe("A quiet man who fixes things.");
  });

  it("materializes the persisted-baseline foot facts at persona creation, keeping authored ones", async () => {
    const created = await expectJson<{ persona: { id: string; profile: { attributes: { id: string; value: unknown; sourceId?: string }[] } } }>(
      await createPersonaRoute(
        apiRequest("/api/personas", {
          body: {
            title: "Brian, barefoot",
            name: "Brian",
            profile: { attributes: [{ id: "feet.arch", value: "high", source: "manual" }] },
          },
        }),
        noParams,
      ),
      201,
    );
    const attributes = created.persona.profile.attributes;
    // The authored value survives; only the gaps fill, with backfill provenance.
    expect(attributes.find((a) => a.id === "feet.arch")?.value).toBe("high");
    expect(attributes.find((a) => a.id === "feet.arch")?.sourceId).toBeUndefined();
    for (const id of ["feet.size", "feet.nails", "feet.toes"]) {
      expect(attributes.find((a) => a.id === id)?.sourceId).toBe("registry-default:feet:v1");
    }
    expect(attributes.map((a) => a.id)).not.toContain("feet.smell");
  });

  // A persona used to be born `intimateRegions: []` and stay there forever, so the
  // player's own body reached every downstream consumer with no intimate anatomy.
  // The create route now seeds it the way the character route does.
  it("seeds the body-config at persona creation — a blank persona is born with anatomy", async () => {
    const created = await expectJson<{
      persona: { profile: { intimateRegions: string[]; attributes: { id: string; value: unknown }[] } };
    }>(
      await createPersonaRoute(
        apiRequest("/api/personas", { body: { title: "Brian, blank", name: "Brian" } }),
        noParams,
      ),
      201,
    );
    // The library's New button posts exactly this — no profile at all.
    expect(created.persona.profile.attributes.find((a) => a.id === "identity.gender")?.value).toBe("female");
    expect(created.persona.profile.intimateRegions).toEqual(["vulva", "breasts"]);
  });

  it("seeds anatomy from an authored gender, and never overwrites a supplied body-config", async () => {
    const male = await expectJson<{ persona: { profile: { intimateRegions: string[] } } }>(
      await createPersonaRoute(
        apiRequest("/api/personas", {
          body: {
            title: "Brian, male",
            name: "Brian",
            profile: { attributes: [{ id: "identity.gender", value: "male", source: "manual" }] },
          },
        }),
        noParams,
      ),
      201,
    );
    expect(male.persona.profile.intimateRegions).toEqual(["penis", "testicles"]);

    // A caller who states the config keeps it, whatever the attributes say.
    const authored = await expectJson<{ persona: { profile: { intimateRegions: string[] } } }>(
      await createPersonaRoute(
        apiRequest("/api/personas", {
          body: { title: "Brian, authored", name: "Brian", profile: { intimateRegions: ["penis"] } },
        }),
        noParams,
      ),
      201,
    );
    expect(authored.persona.profile.intimateRegions).toEqual(["penis"]);
  });

  it("gets and deletes a persona; a foreign id is a 404", async () => {
    const got = await getPersonaRoute(apiRequest("/api/personas/x"), routeCtx({ id: personaId }));
    expect(got.status).toBe(200);

    await expectApiError(
      await getPersonaRoute(apiRequest("/api/personas/x"), routeCtx({ id: "nope-not-a-real-id" })),
      404,
    );

    const gone = await deletePersonaRoute(
      apiRequest("/api/personas/x", { method: "DELETE" }),
      routeCtx({ id: personaId }),
    );
    expect(gone.status).toBe(200);
    await expectApiError(await getPersonaRoute(apiRequest("/api/personas/x"), routeCtx({ id: personaId })), 404);
  });
});

registerPortraitStudioCases({ ready, authState, civitaiTokenFixture, waitForJob });
