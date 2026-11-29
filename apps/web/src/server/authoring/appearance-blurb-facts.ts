import { createHash } from "node:crypto";
import { attributeRegistry } from "@/contracts/attributes";
import { humanizeVocabularyValue, resolveAttributes, type AttributeValue } from "@/contracts/attributes/value";
import { realizeBody } from "@/contracts/species";
import type { CharacterProfile } from "@/contracts/world/profile";

/** Only controlled, ordinary visual vocabulary crosses the generation boundary. */
const GLANCE_FIELDS = [
  "build.height", "build.frame",
  "face.shape", "eyes.color", "eyes.shape", "skin.tone",
  "hair.color", "hair.length", "hair.texture", "hair.arrangement", "hair.style",
] as const;
const RECIPE = "appearance-glance-v1";

// hair.style is free text. Only exact known display phrases may become facts;
// freeform notes remain on the sheet and never reach this generation lane.
const HAIR_STYLES = new Map<string, { arrangement: string; phrase: string }>([
  ["loose", { arrangement: "loose", phrase: "worn loose" }],
  ["worn loose", { arrangement: "loose", phrase: "worn loose" }],
  ["down", { arrangement: "loose", phrase: "worn loose" }],
  ["ponytail", { arrangement: "ponytail", phrase: "in a ponytail" }],
  ["high ponytail", { arrangement: "ponytail", phrase: "in a high ponytail" }],
  ["low ponytail", { arrangement: "ponytail", phrase: "in a low ponytail" }],
  ["braid", { arrangement: "braid", phrase: "in a braid" }],
  ["french braid", { arrangement: "braid", phrase: "in a French braid" }],
  ["side braid", { arrangement: "braid", phrase: "in a side braid" }],
  ["bun", { arrangement: "bun", phrase: "in a bun" }],
  ["high bun", { arrangement: "bun", phrase: "in a high bun" }],
  ["low bun", { arrangement: "bun", phrase: "in a low bun" }],
]);

export interface AppearanceBlurbFact {
  readonly attributeId: string;
  readonly label: string;
  readonly value: string;
  readonly phrase: string;
}

/** The caller may supply already resolved and perception-filtered turn attributes. */
export function selectAppearanceBlurbFacts(
  profile: CharacterProfile,
  values: readonly AttributeValue[] = resolveAttributes(profile.attributes, []),
): AppearanceBlurbFact[] {
  const body = realizeBody(profile);
  const byId = new Map(values.map((value) => [value.id, value.value]));
  return GLANCE_FIELDS.flatMap<AppearanceBlurbFact>((attributeId) => {
    const value = byId.get(attributeId);
    const def = attributeRegistry.byId(attributeId);
    if (typeof value !== "string" || value === "none" || value === "other" ||
        !def || def.excludeFromPrompts || !body.isAttributeApplicable(def)) return [];
    if (attributeId === "hair.style") {
      const style = HAIR_STYLES.get(value.trim().replace(/\s+/g, " ").toLowerCase());
      const arrangement = byId.get("hair.arrangement");
      const length = byId.get("hair.length");
      if (!style || length === "shaved" ||
          (arrangement && arrangement !== "other" && arrangement !== style.arrangement)) return [];
      return [{ attributeId, label: def.label, value: style.phrase, phrase: style.phrase }];
    }
    if (def.valueType !== "enum" || !def.allowedValues?.includes(value)) return [];
    if (attributeId === "hair.arrangement" && byId.get("hair.length") === "shaved") return [];
    return [{ attributeId, label: def.label, value, phrase: humanizeVocabularyValue(value) }];
  });
}

export function appearanceBlurbFingerprint(facts: readonly AppearanceBlurbFact[]): string {
  const values = [...facts]
    .sort((a, b) => a.attributeId.localeCompare(b.attributeId))
    .map(({ attributeId, value }) => [attributeId, value]);
  return `${RECIPE}:${createHash("sha256").update(JSON.stringify(values)).digest("hex")}`;
}

const FACE_SHAPE: Readonly<Record<string, string>> = {
  heart: "heart-shaped", diamond: "diamond-shaped", soft_rounded: "softly rounded",
};
const EYE_SHAPE: Readonly<Record<string, string>> = {
  almond: "almond-shaped", round: "round", hooded: "hooded",
};
const HAIR_LENGTH: Readonly<Record<string, string>> = {
  shaved: "shaved to the scalp", buzzed: "buzzed short", short: "cut short",
  chin_length: "to the chin", shoulder_length: "to the shoulders", mid_back: "to mid-back",
  waist_length: "to the waist", feet_length: "to the feet",
};
const HAIR_ARRANGEMENT: Readonly<Record<string, string>> = {
  loose: "worn loose", ponytail: "in a ponytail", braid: "in a braid", bun: "in a bun",
};

const article = (phrase: string) => `${/^[aeiou]/i.test(phrase) ? "an" : "a"} ${phrase}`;
const join = (values: string[]) =>
  values.length > 2
    ? `${values.slice(0, -1).join(", ")}, and ${values.at(-1)}`
    : values.join(" and ");

export function appearanceBlurbCandidates(facts: readonly AppearanceBlurbFact[]): string[] {
  const byId = new Map(facts.map((fact) => [fact.attributeId, fact]));
  const phrase = (id: string, substitutions?: Readonly<Record<string, string>>) => {
    const fact = byId.get(id);
    return fact ? substitutions?.[fact.value] ?? fact.phrase : "";
  };
  const height = phrase("build.height");
  const frame = phrase("build.frame");
  const face = phrase("face.shape", FACE_SHAPE);
  const eyes = [phrase("eyes.shape", EYE_SHAPE), phrase("eyes.color")].filter(Boolean).join(" ");
  const hairAppearance = [phrase("hair.texture"), phrase("hair.color")].filter(Boolean).join(" ");
  const hairPresentation = [
    phrase("hair.style") || phrase("hair.arrangement", HAIR_ARRANGEMENT),
    phrase("hair.length", HAIR_LENGTH),
  ].filter(Boolean);
  const build = [height && article(`${height} stature`), frame && article(`${frame} frame`)].filter(Boolean);
  const features = [
    face && article(`${face} face`),
    eyes && `${eyes} eyes`,
    phrase("skin.tone") && `${phrase("skin.tone")} skin`,
    (hairAppearance || hairPresentation.length) && [hairAppearance, "hair", ...hairPresentation].filter(Boolean).join(" "),
  ].filter((value): value is string => typeof value === "string" && value.length > 0);
  if (!build.length && !features.length) return [];

  const faceAndSkin = [
    phrase("skin.tone") && `${phrase("skin.tone")} skin`,
    face && article(`${face} face`),
    eyes && `${eyes} eyes`,
  ].filter(Boolean);
  const stature = ["average", "below average", "above average"].includes(height) ? `of ${height} height` : height;
  const buildSentence = stature
    ? `They are ${stature}${frame ? ` with ${article(`${frame} frame`)}` : ""}.`
    : frame ? `They have ${article(`${frame} frame`)}.` : "";
  const faceSentence = faceAndSkin.length ? `They have ${join(faceAndSkin)}.` : "";
  const hairSentence = (hairAppearance || hairPresentation.length)
    ? `Their ${[hairAppearance, "hair"].filter(Boolean).join(" ")} is ${join(hairPresentation)}.`
    : "";
  const length = byId.get("hair.length")?.value;
  const loose = phrase("hair.style") === "worn loose" ||
    (!phrase("hair.style") && byId.get("hair.arrangement")?.value === "loose");
  const plainHair = loose && length === "shoulder_length"
    ? `Their ${[hairAppearance, "hair"].filter(Boolean).join(" ")} falls loosely to their shoulders.`
    : hairAppearance && !hairPresentation.length ? `They have ${hairAppearance} hair.`
    : hairPresentation.some((part) => part.startsWith("to "))
      ? `They have ${[hairAppearance, "hair", ...hairPresentation].filter(Boolean).join(" ")}.`
      : hairSentence;
  const all = [...build, ...features];
  return [...new Set([
    [buildSentence, faceSentence, plainHair].filter(Boolean).join(" "),
    `They have ${join(all)}.`,
    [faceSentence, plainHair, buildSentence].filter(Boolean).join(" "),
  ])];
}
