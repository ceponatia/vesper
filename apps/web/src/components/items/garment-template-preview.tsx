"use client";

import {
  BRA_TEMPLATE_DEFAULTS,
  braFasteningStyleSchema,
  braFasteningStyles,
  braShoulderStrapStyleSchema,
  braShoulderStrapStyles,
  clothingCategoryById,
  garmentBlueprintForSeed,
  resolveBraOverrides,
  type BraOverrides,
  type GarmentBehavior,
} from "@/contracts";
import { Button } from "@/components/ui/button";
import { Disclosure } from "@/components/ui/disclosure";
import { Field } from "@/components/ui/field";
import { Select } from "@/components/ui/select";

const actionLabel: Readonly<Record<GarmentBehavior, string>> = {
  linear_front_closure: "Open and close individual fasteners",
  zipper_closure: "Open and close zipper",
  tie_closure: "Tie and untie",
  rollable_sleeve: "Roll and unroll",
  adjustable_strap: "Adjust strap",
  tuckable_hem: "Tuck and untuck",
  liftable_hem: "Lift and lower hem",
};

const shoulderStrapLabel: Readonly<Record<(typeof braShoulderStrapStyles)[number], string>> = {
  adjustable: "Adjustable",
  fixed: "Fixed",
};

const fasteningLabel: Readonly<Record<(typeof braFasteningStyles)[number], string>> = {
  back_clasp: "Back clasp",
  tie_back: "Tie back",
  no_fastening: "No fastening",
  pullover: "Pullover",
};

interface GarmentTemplatePreviewProps {
  category: string;
  coverage: readonly string[];
  braOverrides: BraOverrides | null;
  onChange: (overrides: BraOverrides | null) => void;
}

/** Render the construction that a new copy of this item will receive in play. */
export function GarmentTemplatePreview({ category, coverage, braOverrides, onChange }: GarmentTemplatePreviewProps) {
  const categoryId = clothingCategoryById(category)?.id;
  if (!categoryId) return null;
  const isBra = categoryId === "bra";
  const choices = resolveBraOverrides(braOverrides);
  const blueprint = garmentBlueprintForSeed({
    categoryId,
    coverage,
    ...(isBra && braOverrides ? { braOverrides } : {}),
  });
  const actions = new Map(blueprint.behaviors.map((binding) => [binding.partId, binding]));
  const hasOverrides =
    choices.shoulderStraps !== BRA_TEMPLATE_DEFAULTS.shoulderStraps ||
    choices.fastening !== BRA_TEMPLATE_DEFAULTS.fastening;

  const change = (next: Required<BraOverrides>) => {
    const { shoulderStraps, fastening } = next;
    if (shoulderStraps === BRA_TEMPLATE_DEFAULTS.shoulderStraps && fastening === BRA_TEMPLATE_DEFAULTS.fastening) {
      onChange(null);
    } else {
      onChange({
        ...(shoulderStraps === BRA_TEMPLATE_DEFAULTS.shoulderStraps ? {} : { shoulderStraps }),
        ...(fastening === BRA_TEMPLATE_DEFAULTS.fastening ? {} : { fastening }),
      });
    }
  };

  return (
    <Disclosure title="Garment parts & interactions" description="What a new copy of this item can do in play.">
      {isBra ? (
        <>
          <div className="grid gap-4 sm:grid-cols-2">
            <Field label="Shoulder straps">
              {(id) => (
                <Select id={id} value={choices.shoulderStraps} onChange={(event) => {
                  const style = braShoulderStrapStyleSchema.safeParse(event.target.value);
                  if (style.success) change({ ...choices, shoulderStraps: style.data });
                }}>
                  {braShoulderStrapStyles.map((style) => <option key={style} value={style}>{shoulderStrapLabel[style]}</option>)}
                </Select>
              )}
            </Field>
            <Field label="Fastening style">
              {(id) => (
                <Select id={id} value={choices.fastening} onChange={(event) => {
                  const style = braFasteningStyleSchema.safeParse(event.target.value);
                  if (style.success) change({ ...choices, fastening: style.data });
                }}>
                  {braFasteningStyles.map((style) => <option key={style} value={style}>{fasteningLabel[style]}</option>)}
                </Select>
              )}
            </Field>
          </div>
          {hasOverrides ? (
            <div><Button variant="ghost" size="sm" onClick={() => onChange(null)}>Use category defaults</Button></div>
          ) : null}
        </>
      ) : null}
      {blueprint.behaviors.length === 0 ? (
        <p className="text-xs text-paper-500">No special interactions.</p>
      ) : null}
      <ul className="grid gap-x-4 gap-y-2 sm:grid-cols-2">
        {blueprint.nodes.map((node) => {
          const action = actions.get(node.id);
          const label = node.id === blueprint.rootNodeId ? "Garment body" : (node.aliases[0] ?? node.id.replace(/_/g, " "));
          return (
            <li key={node.id} className="min-w-0">
              <span className="block text-sm text-paper-200 first-letter:uppercase">{label}</span>
              {action ? (
                <span className="block text-xs text-paper-500">
                  {actionLabel[action.behavior]}
                  {action.fastenerCount === undefined
                    ? ""
                    : ` (${action.fastenerCount} ${node.id === "back_closure" ? "hooks" : "fasteners"})`}
                </span>
              ) : null}
            </li>
          );
        })}
      </ul>
    </Disclosure>
  );
}
