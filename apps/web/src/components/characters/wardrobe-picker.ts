"use client";

import { useCallback, useMemo } from "react";
import { clothingCategories, wearerTargets } from "@/contracts";
import { itemsApi, type ApiResult, type ItemSummary } from "@/lib/client/api";
import { groupClothingItems, slotCategoryOptions, type ClothingSlot } from "@/lib/clothing-slots";
import { useAsyncData } from "@/components/hooks/use-async";
import type { EntityPickerEntry, EntityPickerFacet } from "@/components/library/entity-picker";
import { itemCardChips, itemCardGroup } from "@/components/library/item-facets";

export const wardrobeLayerLabels = ["underwear", "base", "mid", "outer"] as const;

const wearerFacet: EntityPickerFacet = {
  id: "wearer",
  label: "Wearer",
  options: wearerTargets.map((w) => ({ id: w.id, label: w.label })),
};

function itemEntry(item: ItemSummary): EntityPickerEntry {
  return {
    id: item.id,
    name: item.name,
    imageId: item.imageId,
    chips: itemCardChips(item),
    group: itemCardGroup(item, "clothing") ?? undefined,
  };
}

/** Shared read/picker mechanics, not the editor's preset or live equip state. */
export function useWardrobePicker(itemIds: string[], pickerSlot: ClothingSlot | null) {
  // Resolve saved ids directly, independent of the recent-items browse cap.
  const idsKey = itemIds.join(",");
  const resolved = useAsyncData<ItemSummary[]>(
    () => itemIds.length > 0
      ? itemsApi.listByIds(itemIds)
      : Promise.resolve<ApiResult<ItemSummary[]>>({ ok: true, data: [] }),
    [idsKey],
  );
  const byId = useMemo(
    () => new Map((resolved.data ?? []).map((item) => [item.id, item])),
    [resolved.data],
  );
  const { slotRows, other } = groupClothingItems(itemIds, (id) => byId.get(id)?.definition.category);

  const searchClothing = useCallback(
    async (q: string, facets: Record<string, string>): Promise<ApiResult<EntityPickerEntry[]>> => {
      const result = await itemsApi.list({
        kind: "clothing",
        q,
        category: facets.category,
        wearer: facets.wearer,
        color: facets.color,
      });
      if (!result.ok) return result;
      // A slot can span categories; scope results locally until a facet is picked.
      const scoped = pickerSlot && !facets.category
        ? result.data.filter((item) => item.definition.category !== null && pickerSlot.categories.includes(item.definition.category))
        : result.data;
      return { ok: true, data: scoped.map(itemEntry) };
    },
    [pickerSlot],
  );

  const pickerFacets: EntityPickerFacet[] = [
    {
      id: "category",
      label: "Category",
      options: pickerSlot ? slotCategoryOptions(pickerSlot) : clothingCategories.map((c) => ({ id: c.id, label: c.label })),
    },
    wearerFacet,
  ];

  return { resolved, byId, slotRows, other, searchClothing, pickerFacets };
}
