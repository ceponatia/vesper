import { z } from "zod";
import { characterProfileSchema, type CharacterProfile } from "./profile";

type Primitive = string | number | boolean;
type ArrayEntry<T> = T extends readonly (infer Entry)[] ? Entry : T;
type ObjectFields<T> = T extends object ? keyof T : never;
type FieldValue<T, Field> = T extends object ? (Field extends keyof T ? T[Field] : never) : never;

/**
 * Each authored field must be accounted for, including optional fields and
 * members inside lists and unions. A selection replaces an authored group as
 * a whole so its related settings stay consistent.
 */
export type WorldCharacterImportShape<T> =
  [NonNullable<T>] extends [Primitive | readonly Primitive[]] ? true
    : { [Field in ObjectFields<ArrayEntry<NonNullable<T>>>]: WorldCharacterImportShape<
        FieldValue<ArrayEntry<NonNullable<T>>, Field>
      > };

const preferenceRule = {
  acceptance: true,
  disposition: true,
  motivation: true,
  initiation: true,
  lead: true,
  boundary: true,
  privateOnly: true,
  scent: true,
} as const;

const reaction = { kind: true, intensity: true, hint: true } as const;

const authoredProfileGroups = {
  creationBrief: { label: "Original character brief", shape: true },
  bio: { label: "Biography", shape: true },
  personality: { label: "Personality", shape: true },
  voice: { label: "Voice", shape: true },
  intimacy: { label: "Intimate disposition", shape: true },
  intimatePreference: {
    label: "Intimate preferences",
    shape: {
      ...preferenceRule,
      interest: true,
      overrides: { ...preferenceRule, action: true, role: true },
    },
  },
  microExemplars: { label: "Dialogue examples", shape: { situation: true, line: true } },
  voiceAnchors: {
    label: "Voice anchors",
    shape: { cadence: true, petPhrases: true, neverSays: true },
  },
  age: { label: "Age", shape: true },
  speciesId: { label: "Species", shape: true },
  heritageId: { label: "Heritage", shape: true },
  bodyPlanId: { label: "Body plan", shape: true },
  intimateRegions: { label: "Intimate anatomy", shape: true },
  bodyFeatures: { label: "Body features", shape: true },
  attributes: {
    label: "Appearance and attributes",
    shape: { id: true, value: true, source: true, sourceId: true, note: true },
  },
  tags: { label: "Disposition tags", shape: true },
  preferences: {
    label: "Likes and dislikes",
    shape: { target: true, valence: true, intensity: true, hint: true },
  },
  socialCards: {
    label: "Social reaction cards",
    shape: {
      id: true, label: true, description: true, kind: true, triggers: true, severity: true,
      defaultReaction: reaction, reactionOverrides: { tag: true, toReaction: reaction },
    },
  },
  drives: {
    label: "Authored drives",
    shape: { want: true, why: true, secrecy: true, revealBand: { axis: true, band: true } },
  },
  traits: {
    label: "Personality traits",
    shape: { id: true, value: true, source: true, sourceId: true, note: true },
  },
  playerRelationship: {
    label: "Authored starting relationship",
    shape: {
      familiarity: true, regard: true, kind: true, history: true,
      presented: { lean: true, note: true }, looming: true, note: true,
    },
  },
  aliases: { label: "Aliases", shape: true },
  outfits: { label: "Authored outfits", shape: { id: true, name: true, items: true } },
  schedule: {
    label: "Schedule",
    shape: {
      startMinute: true, endMinute: true, locationName: true, activity: true,
      kind: true, days: true, outfitPresetId: true,
    },
  },
} as const satisfies {
  [Key in keyof CharacterProfile]-?: { label: string; shape: WorldCharacterImportShape<CharacterProfile[Key]> };
};

export const worldCharacterImportValuesSchema = z.object({
  name: z.string(),
  /** The Library card's tags, distinct from profile.tags (disposition). */
  tags: z.array(z.string()),
  profile: characterProfileSchema,
});
export type WorldCharacterImportValues = z.infer<typeof worldCharacterImportValuesSchema>;

const profileKeys = Object.keys(authoredProfileGroups) as (keyof typeof authoredProfileGroups)[];
const profileField = (key: keyof typeof authoredProfileGroups) => key === "tags" ? "profile.tags" : key;
const importFieldIds = new Set<string>(["name", "tags", ...profileKeys.map(profileField)]);
const fieldSchema = z.string().refine((field) => importFieldIds.has(field), {
  message: "Select an authored character field listed in the import preview",
});

const differenceSchema = z.object({
  field: fieldSchema,
  label: z.string(),
  current: z.json().optional(),
  incoming: z.json().optional(),
});
export type WorldCharacterDifference = z.infer<typeof differenceSchema>;

export const worldCharacterImportPreviewSchema = z.discriminatedUnion("status", [
  z.object({
    status: z.literal("ready"),
    actorId: z.string().min(1),
    characterName: z.string(),
    previewToken: z.string().min(1),
    differences: z.array(differenceSchema),
  }),
  z.object({
    status: z.literal("unavailable"),
    reason: z.enum(["source_missing", "source_invalid", "copy_missing"]),
  }),
]);
export type WorldCharacterImportPreview = z.infer<typeof worldCharacterImportPreviewSchema>;

export const applyWorldCharacterImportSchema = z.strictObject({
  actorId: z.string().min(1).max(256),
  previewToken: z.string().min(1).max(256),
  fields: z.array(fieldSchema).min(1).max(importFieldIds.size)
    .refine((fields) => new Set(fields).size === fields.length, "Select each field only once"),
  requestId: z.string().min(1).max(128),
});
export type ApplyWorldCharacterImport = z.infer<typeof applyWorldCharacterImportSchema>;

export const worldCharacterImportResultSchema = z.object({ status: z.enum(["applied", "replayed"]) });

function jsonValue(value: unknown): WorldCharacterDifference["current"] {
  if (value === undefined) return undefined;
  // Ignore object key order, including nested keys, since jsonb may reorder them.
  // Array order stays meaningful for fields such as outfits and dialogue examples.
  return JSON.parse(JSON.stringify(value, (_key, entry: unknown) => {
    if (entry === null || typeof entry !== "object" || Array.isArray(entry)) return entry;
    return Object.fromEntries(Object.entries(entry).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0));
  })) as WorldCharacterDifference["current"];
}

export function worldCharacterAuthoredFields(character: WorldCharacterImportValues) {
  return [
    { field: "name", label: "Name", value: jsonValue(character.name) },
    { field: "tags", label: "Library tags", value: jsonValue(character.tags) },
    ...profileKeys.map((key) => ({
      field: profileField(key),
      label: authoredProfileGroups[key].label,
      value: jsonValue(character.profile[key]),
    })),
  ];
}

export function diffWorldCharacterProfile(
  current: WorldCharacterImportValues,
  incoming: WorldCharacterImportValues,
): WorldCharacterDifference[] {
  const currentValues = new Map(worldCharacterAuthoredFields(current).map(({ field, value }) => [field, value]));
  return worldCharacterAuthoredFields(incoming).flatMap(({ field, label, value }) => {
    const current = currentValues.get(field);
    if (JSON.stringify(current) === JSON.stringify(value)) return [];
    return [{ field, label, current, incoming: value }];
  });
}

export function applyWorldCharacterProfileFields(
  current: WorldCharacterImportValues,
  incoming: WorldCharacterImportValues,
  fields: readonly string[],
): WorldCharacterImportValues {
  const selected = new Set(fields);
  const profile = { ...current.profile };
  const apply = <Field extends keyof CharacterProfile>(field: Field) => {
    profile[field] = incoming.profile[field];
  };
  for (const key of profileKeys) {
    if (selected.has(profileField(key))) apply(key);
  }
  return structuredClone({
    name: selected.has("name") ? incoming.name : current.name,
    tags: selected.has("tags") ? incoming.tags : current.tags,
    profile,
  });
}
