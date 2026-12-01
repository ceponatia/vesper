import { z } from "zod";

/** Authoring choices, independent of the item's saved Layer and Coverage. */
export const braShoulderStrapStyles = ["adjustable", "fixed"] as const;
export const braFasteningStyles = ["back_clasp", "tie_back", "no_fastening", "pullover"] as const;
export const braShoulderStrapStyleSchema = z.enum(braShoulderStrapStyles);
export const braFasteningStyleSchema = z.enum(braFasteningStyles);

export const braOverridesSchema = z
  .object({
    shoulderStraps: braShoulderStrapStyleSchema.optional(),
    fastening: braFasteningStyleSchema.optional(),
  })
  .strict();
export type BraOverrides = z.infer<typeof braOverridesSchema>;

/** The unchanged Bra template is the default for existing and unedited items. */
export const BRA_TEMPLATE_DEFAULTS = {
  shoulderStraps: "adjustable",
  fastening: "back_clasp",
} as const;

export function resolveBraOverrides(overrides: BraOverrides | null | undefined): Required<BraOverrides> {
  return {
    shoulderStraps: overrides?.shoulderStraps ?? BRA_TEMPLATE_DEFAULTS.shoulderStraps,
    fastening: overrides?.fastening ?? BRA_TEMPLATE_DEFAULTS.fastening,
  };
}
