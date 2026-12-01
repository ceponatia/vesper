import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  applyGarmentOperations,
  braFasteningStyles,
  emptyChatGarmentStore,
  garmentEffectiveCoverage,
  garmentReadout,
  GARMENT_UNIT_ONE,
  resolveGarmentBlueprint,
  wornGarmentInstances,
} from "@/contracts";
import { itemDetailSchema } from "@/lib/client/api/library";
import { syncChatGarments } from "@/server/engine/chat-garments";
import { POST } from "./route";
import { GET, PATCH } from "./[id]/route";

const auth = vi.hoisted(() => ({
  user: { id: "", email: "", name: "Garment options", role: "admin" as const },
}));
vi.mock("@/server/auth", async () => (await import("@/server/test-support")).routeAuthModule(auth));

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

const ready = await probeIntegrationDb("garment-overrides.int.test", "items");
const definition = { category: "bra", coverage: ["chest", "back"], layer: 2 };
const itemPath = "/api/items";
const firstActor = "c:one";
const secondActor = "c:two";

beforeAll(async () => {
  if (ready) bindAuthUser(auth, await seedTestUser("item-garment-overrides"));
});

afterAll(async () => {
  if (ready) await purgeOwnerRows([auth.user.id]);
  await endTestPool();
});

async function createItem() {
  const { item } = await expectJson<{ item: { id: string } }>(
    await POST(apiRequest(itemPath, { method: "POST", body: { kind: "clothing", name: "Test top", definition } }), routeCtx()),
    201,
  );
  return item.id;
}

async function patchItem(id: string, patch: Record<string, unknown>) {
  return expectJson(
    await PATCH(apiRequest(`${itemPath}/${id}`, { method: "PATCH", body: { definition: patch } }), routeCtx({ id })),
    200,
  );
}

async function openItem(id: string) {
  const result = await expectJson<{ item: unknown }>(
    await GET(apiRequest(`${itemPath}/${id}`), routeCtx({ id })),
    200,
  );
  return itemDetailSchema.parse(result.item);
}

async function wear(id: string, actorId: string, store = emptyChatGarmentStore()) {
  const result = await syncChatGarments({
    store, ownerId: auth.user.id, actors: [{ actorId, wornItemIds: [id] }], atMinutes: 1,
  });
  const garment = wornGarmentInstances(result, actorId)[0];
  if (!garment) throw new Error("The saved item did not mint a worn copy");
  const { blueprint, reliable } = resolveGarmentBlueprint(result, garment);
  expect(reliable).toBe(true);
  return { result, garment, blueprint, readout: garmentReadout(garment, blueprint) };
}

describe.runIf(ready)("Bra overrides through the item form's persistence and game mint", () => {
  it("reopens each style and changes only the selected controls on freshly created copies", async () => {
    const id = await createItem();
    const initial = await wear(id, firstActor);
    expect((await openItem(id)).definition.braOverrides).toBeNull();
    expect(initial.readout.controls.find((control) => control.behavior === "linear_front_closure")?.fastenerCount).toBe(3);

    for (const fastening of braFasteningStyles) {
      const shoulderStraps = fastening === "back_clasp" || fastening === "pullover" ? "fixed" : "adjustable";
      const braOverrides = { fastening, shoulderStraps };
      await patchItem(id, { braOverrides });
      expect((await openItem(id)).definition).toMatchObject({ ...definition, braOverrides });
      const fresh = await wear(id, secondActor, initial.result);
      const closure = fresh.readout.controls.filter((control) => control.channel === "closure");
      expect(closure.map(({ behavior }) => behavior)).toEqual(
        fastening === "back_clasp" ? ["linear_front_closure"] : fastening === "tie_back" ? ["tie_closure"] : [],
      );
      expect(fresh.readout.controls.filter((control) => control.behavior === "adjustable_strap")).toHaveLength(
        shoulderStraps === "fixed" ? 0 : 2,
      );
      expect(fresh.readout.covers).toEqual(expect.arrayContaining(definition.coverage));
      const existing = wornGarmentInstances(fresh.result, firstActor)[0];
      expect(existing).toEqual(initial.garment);

      if (fastening === "tie_back") {
        const partId = closure[0]?.partId;
        if (!partId) throw new Error("Missing tie control");
        expect(closure[0]?.fastenerCount).toBeNull();
        const setTie = (openness: number, store = fresh.result) =>
          applyGarmentOperations(store, [{
            kind: "set_closure", partId, garmentId: fresh.garment.id, state: { kind: "continuous", openness },
          }], { atMinutes: 2 });
        const halfway = setTie(GARMENT_UNIT_ONE / 2);
        expect(halfway.store).toEqual(fresh.result);
        const untied = setTie(GARMENT_UNIT_ONE);
        const after = wornGarmentInstances(untied.store, secondActor)[0];
        if (!after) throw new Error("Opening a tie unexpectedly removed the garment");
        expect(after.presentation.closure[partId]).toEqual({ kind: "continuous", openness: GARMENT_UNIT_ONE });
        expect(garmentEffectiveCoverage(after, fresh.blueprint).covers).toEqual(fresh.readout.covers);
        const tied = setTie(0, untied.store);
        expect(wornGarmentInstances(tied.store, secondActor)[0]?.presentation.closure[partId]).toEqual({
          kind: "continuous", openness: 0,
        });
      }
      if (fastening === "pullover") {
        const doffed = await syncChatGarments({
          store: fresh.result, ownerId: auth.user.id, actors: [{ actorId: secondActor, wornItemIds: [] }], atMinutes: 2,
        });
        expect(wornGarmentInstances(doffed, secondActor)).toEqual([]);
        expect(doffed.instances.find((item) => item.id === fresh.garment.id)?.locus.kind).toBe("wardrobe");
      }
    }
  });

  it("clears overrides on reset or a category change, even if the client omits the old override", async () => {
    const id = await createItem();
    await patchItem(id, { braOverrides: { fastening: "tie_back" } });
    await patchItem(id, { braOverrides: null });
    expect((await openItem(id)).definition.braOverrides).toBeNull();
    expect((await wear(id, firstActor)).readout.controls.some((control) => control.fastenerCount === 3)).toBe(true);
    await patchItem(id, { braOverrides: { fastening: "pullover" } });
    await patchItem(id, { category: "top" });
    expect((await openItem(id)).definition).toMatchObject({ category: "top", braOverrides: null });
    await patchItem(id, { category: "bra" });
    expect((await openItem(id)).definition.braOverrides).toBeNull();
  });
});
