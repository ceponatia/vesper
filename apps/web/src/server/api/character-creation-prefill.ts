import {
  attributeRegistry,
  DEFAULT_BODY_PLAN_ID,
  DEFAULT_SPECIES_ID,
  realizeBody,
  type AttributeValue,
  type RealizeBodyInput,
} from "@/contracts";

// One manual-creation preset. These are ordinary editable attributes, not
// registry or species defaults: changing this table never changes a saved body.
const femaleHumanPrefill = {
  "identity.heritage": "caucasian",
  "build.musculature": "lightly_toned",
  "build.weight_presentation": "average",
  "build.pregnancy": "none",
  "skin.undertone": "neutral",
  "skin.texture": "smooth",
  "hair.length": "mid_back",
  "hair.texture": "straight",
  "hair.density": "medium",
  "hair.strand_thickness": "medium",
  "hair.condition": "healthy",
  "face.shape": "oval",
  "face.freckles": "none",
  "face.expression_default": "neutral",
  "eyes.pupil": "round",
  "eyes.luminosity": "none",
  "eyes.shape": "almond",
  "brows.shape": "arched",
  "brows.thickness": "medium",
  "nose.shape": "straight",
  "nose.size": "medium",
  "nose.piercings": "none",
  "lips.fullness": "full",
  "lips.shape": "cupids_bow",
  "lips.piercings": "none",
  "teeth.shape": "even",
  "teeth.condition": "white",
  "ears.shape": "rounded",
  "ears.piercings": "none",
  "neck.length": "average",
  "neck.throat_prominence": "smooth",
  "shoulders.width": "average",
  "shoulders.slope": "gently_sloped",
  "chest.hair": "none",
  "waist.definition": "cinched",
  "hips.width": "wide",
  "buttocks.size": "full",
  "buttocks.shape": "bubble",
  "buttocks.firmness": "plush",
  "buttocks.cheek_separation": "average",
  "buttocks.dimples": "none",
  "buttocks.texture": "smooth",
  "buttocks.hair": "none",
  "buttocks.sensitivity": "average",
  "arms.build": "toned",
  "arms.hair": "none",
  "hands.size": "slender",
  "hands.texture": "soft",
  "hands.nails": "long",
  "legs.build": "toned",
  "legs.length": "long",
  "legs.hair": "none",
  "feet.smell": "sour_sweat",
  "breasts.size": "full",
  "breasts.shape": "projected",
  "breasts.augmentation": "natural",
  "breasts.fullness": "supple",
  "breasts.visible_veins": "none",
  "breasts.sensitivity": "average",
  "breasts.nipples": "thick",
  "breasts.areola": "large",
  "breasts.areola_color": "rose",
  "vulva.mons": "soft",
  "vulva.pubic_hair_density": "moderate",
  "vulva.pubic_hair_style": "natural",
  "vulva.shape": "puffy",
  "vulva.labia_color": "rose",
  "vulva.texture": "meaty",
  "vulva.swelling": "puffy",
  "vulva.wetness": "dewy",
  "vulva.scent": "fishy",
  "vulva.taste": "metallic",
  "vulva.labia_majora": "puffy",
  "vulva.labia_minora": "protruding",
  "vulva.clitoral_hood": "tight",
  "vulva.inner_color": "soft_pink",
  "vulva.tightness": "relaxed",
  "anus.appearance": "tight_pucker",
  "anus.color": "rose",
  "anus.tightness": "very_tight",
  "anus.texture": "smooth",
  "anus.hair": "none",
  "anus.sensitivity": "average",
  "anus.lubrication": "dry",
  "anus.scent": "earthy",
  "perineum.texture": "soft",
  "perineum.sensitivity": "average",
  "perineum.hair": "none",
} as const;

export function prefillFemaleHumanAttributes(
  existing: readonly AttributeValue[],
  body: RealizeBodyInput,
): AttributeValue[] {
  const realized = realizeBody(body);
  if (
    realized.speciesId !== DEFAULT_SPECIES_ID ||
    realized.bodyPlanId !== DEFAULT_BODY_PLAN_ID ||
    !existing.some(({ id, value }) => id === "identity.gender" && value === "female")
  ) {
    return [...existing];
  }

  const present = new Set(existing.map(({ id }) => id));
  const additions: AttributeValue[] = [];
  for (const [id, value] of Object.entries(femaleHumanPrefill)) {
    const def = attributeRegistry.byId(id);
    if (!def || present.has(id) || !realized.isAttributeApplicable(def)) continue;
    // Preserve curated defaults and explicit species rules even if the preset
    // or registry changes later. Do not invent new vocabulary.
    if (def.defaultValue !== undefined || realized.defaultValueFor(def) !== undefined) continue;
    const allowed = realized.allowedValuesFor(def);
    if (allowed && !allowed.includes(value)) continue;
    const parsed = attributeRegistry.parseValue(id, value);
    if (parsed.ok) additions.push({ id: def.id, value: parsed.value, source: "creation" });
  }
  return [...existing, ...additions];
}
