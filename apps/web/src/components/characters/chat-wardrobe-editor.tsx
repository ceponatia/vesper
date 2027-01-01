"use client";

import { useState } from "react";
import type { OutfitPreset } from "@/contracts";
import { clothingSlots, type ClothingSlot } from "@/lib/clothing-slots";
import { itemCardChips } from "@/components/library/item-facets";
import { EntityPickerDialog } from "@/components/library/entity-picker";
import { Tag } from "@/components/ui/tag";
import { useWardrobePicker, wardrobeLayerLabels } from "./wardrobe-picker";

/**
 * The chat Character sheet's structured wardrobe editor: per-body-location
 * equip/remove over the conversation's worn item ids, plus a preset switcher that
 * dresses the character in a named look. Reuses the outfit-editor's slot + picker primitives (`clothingSlots`,
 * `EntityPickerDialog`, `itemsApi`) rather than the session `participant-card` (which is
 * item-instance-coupled and dev-only). Controlled — the sheet owns the state and save.
 */
export interface ChatWardrobeEditorProps {
  wornItemIds: string[];
  outfitPresetId: string;
  /** The character's authored outfit presets — the switcher's options. */
  presets: readonly OutfitPreset[];
  /** Default wearer facet for the add-picker (from identity.gender). */
  wearerHint?: "feminine" | "masculine";
  onChange: (patch: {
    wornItemIds?: string[];
    outfitPresetId?: string;
  }) => void;
}

export function ChatWardrobeEditor({
  wornItemIds,
  outfitPresetId,
  presets,
  wearerHint,
  onChange,
}: ChatWardrobeEditorProps) {
  const [pickerSlot, setPickerSlot] = useState<ClothingSlot | null>(null);
  const [pickerOpen, setPickerOpen] = useState(false);

  const { byId, slotRows, other, searchClothing, pickerFacets } = useWardrobePicker(wornItemIds, pickerSlot);

  const setWorn = (ids: string[]) => onChange({ wornItemIds: ids });
  const removeItem = (itemId: string) => setWorn(wornItemIds.filter((id) => id !== itemId));
  const applyPreset = (preset: OutfitPreset) => onChange({ wornItemIds: [...preset.items], outfitPresetId: preset.id });

  const openPicker = (slot: ClothingSlot | null) => {
    setPickerSlot(slot);
    setPickerOpen(true);
  };

  const renderRow = (itemId: string) => {
    const item = byId.get(itemId);
    return (
      <li key={itemId} className="flex items-center gap-2 rounded-md border border-ink-600 bg-ink-850 px-3 py-2 text-sm">
        <span className={item ? "text-paper-100" : "text-paper-500 italic"}>{item?.name ?? "missing item"}</span>
        {item ? (
          <>
            {itemCardChips(item).map((chip) => (
              <Tag key={chip.label}>{chip.label}</Tag>
            ))}
            {item.definition.layer !== null ? <Tag>{wardrobeLayerLabels[item.definition.layer]}</Tag> : null}
            {item.definition.opacity === "sheer" ? <Tag>sheer</Tag> : null}
          </>
        ) : (
          <Tag tone="danger">not in library</Tag>
        )}
        <button
          type="button"
          onClick={() => removeItem(itemId)}
          className="ml-auto cursor-pointer text-xs text-paper-500 hover:text-danger-300"
        >
          remove
        </button>
      </li>
    );
  };

  const withPresets = presets.filter((p) => p.items.length > 0);

  return (
    <div className="flex flex-col gap-3">
      <span className="text-xs font-medium tracking-wide text-paper-400 uppercase">Wardrobe</span>

      {withPresets.length > 0 ? (
        <div className="flex flex-wrap items-center gap-1.5">
          <span className="text-xs text-paper-500">Dress in:</span>
          {withPresets.map((preset) => (
            <button
              key={preset.id}
              type="button"
              aria-pressed={preset.id === outfitPresetId}
              onClick={() => applyPreset(preset)}
              className={
                preset.id === outfitPresetId
                  ? "cursor-pointer rounded-full border border-accent-500/60 bg-accent-500/10 px-2.5 py-0.5 text-xs text-accent-300"
                  : "cursor-pointer rounded-full border border-ink-500 px-2.5 py-0.5 text-xs text-paper-400 transition-colors hover:border-accent-500/50 hover:text-paper-200"
              }
            >
              {preset.name || "Unnamed"}
            </button>
          ))}
        </div>
      ) : null}

      {clothingSlots.map((slot) => {
        const rows = slotRows.get(slot.id) ?? [];
        return (
          <div key={slot.id} className="flex flex-col gap-1.5">
            <div className="flex items-center gap-3">
              <h4 className="text-[11px] font-medium tracking-wide text-paper-500 uppercase">{slot.label}</h4>
              <button
                type="button"
                onClick={() => openPicker(slot)}
                className="cursor-pointer rounded-md border border-ink-600 px-2 py-0.5 text-xs text-paper-400 transition-colors hover:border-accent-500/60 hover:text-accent-300"
              >
                + Add
              </button>
            </div>
            {rows.length > 0 ? <ul className="flex flex-col gap-1.5">{rows.map(renderRow)}</ul> : null}
          </div>
        );
      })}

      {other.length > 0 ? <ul className="flex flex-col gap-1.5">{other.map(renderRow)}</ul> : null}

      <EntityPickerDialog
        open={pickerOpen}
        onClose={() => setPickerOpen(false)}
        title={pickerSlot ? `Equip — ${pickerSlot.label}` : "Equip clothing"}
        search={searchClothing}
        multi={{
          confirm: (entries) => setWorn([...wornItemIds, ...entries.map((e) => e.id).filter((id) => !wornItemIds.includes(id))]),
          confirmLabel: "Equip",
        }}
        facets={pickerFacets}
        initialFacets={wearerHint ? { wearer: wearerHint } : undefined}
        disabledIds={new Set(wornItemIds)}
        emptyText="No clothing matches — check the wearer filter, or create the garment in the Items library."
      />
    </div>
  );
}
