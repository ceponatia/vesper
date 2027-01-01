import { z } from "zod";
import { calendarStartSchema, type CalendarStart } from "@/lib/clock";
import {
  activeConditionSchema,
  type ActiveCondition,
  attributeValueSchema,
  type AttributeValue,
  chatMemoryTraceSchema,
  emptyChatMemoryTrace,
  chatPulseTraceSchema,
  relationshipTextureSchema,
  type RelationshipTexture,
  type ChatPlayerState,
  chatPlayerStateSchema,
  garmentBehaviors,
  garmentCleanlinessBands,
  garmentConditionKeys,
  garmentCreaseBands,
  garmentDamageKinds,
  garmentDegreeBands,
  garmentDepositFreshnessBands,
  garmentDepositKinds,
  garmentDisplacementKinds,
  garmentPresentationChannels,
  garmentTuckStates,
  garmentWearBands,
  garmentWetnessBands,
  GARMENT_CONDITION_NEUTRAL_BANDS,
  type GarmentOperation,
  emptyChatPlayerState,
  emotionLabelSchema,
  socialReactionCardSchema,
  type SocialReactionCard,
  supportingCastSchema,
  type SupportingCastMember,
} from "@/contracts";
import { textOr } from "../shared";

/**
 * One presentation control on a worn garment (clothing-state-graph slice 3): a
 * part with a behavior binding, its current reading as a BAND (never fixed
 * point), and what that reading currently subtracts from coverage.
 */
export const garmentPartControlSchema = z.object({
  partId: z.string(),
  label: textOr(""),
  behavior: z.enum(garmentBehaviors).catch("tuckable_hem"),
  channel: z.enum(garmentPresentationChannels).catch("tuck"),
  /** Declared fastener count for a `fastener_series` closure; null otherwise. */
  fastenerCount: z.number().int().nullable().catch(null),
  openFasteners: z.array(z.number().int()).catch([]),
  band: z.enum(garmentDegreeBands).nullable().catch(null),
  tuck: z.enum(garmentTuckStates).nullable().catch(null),
  displacementKind: z.enum(garmentDisplacementKinds).nullable().catch(null),
  dropped: z.array(z.string()).catch([]),
});
export type GarmentPartControl = z.infer<typeof garmentPartControlSchema>;

/**
 * The material state of one garment or one of its parts, as BANDS
 * (clothing-state-graph slice 4). Fixed point never crosses this boundary; each
 * channel reads in its own direction (`cleanliness` runs filthy → fresh).
 */
const garmentConditionBandSchema = z.enum([
  ...garmentWetnessBands,
  ...garmentCleanlinessBands,
  ...garmentCreaseBands,
  ...garmentWearBands,
]);
const garmentConditionBandsSchema = z
  .record(z.enum(garmentConditionKeys), garmentConditionBandSchema)
  .catch(() => ({ ...GARMENT_CONDITION_NEUTRAL_BANDS }));

/** A part reading differently from the garment baseline (a wet hem on a dry shirt). */
export const garmentPartConditionSchema = z.object({
  partId: z.string(),
  label: textOr(""),
  /** Only the channels this part overrides, so the record is deliberately sparse. */
  bands: z.record(z.string(), garmentConditionBandSchema).catch({}),
});
export type GarmentPartCondition = z.infer<typeof garmentPartConditionSchema>;

/** A located contaminant: what it is, where, how much, how recent. */
export const garmentDepositReadoutSchema = z.object({
  id: z.string(),
  kind: z.enum(garmentDepositKinds).catch("unknown"),
  partIds: z.array(z.string()).catch([]),
  labels: z.array(z.string()).catch([]),
  intensity: z.enum(garmentDegreeBands).nullable().catch(null),
  freshness: z.enum(garmentDepositFreshnessBands).catch("set"),
});
export type GarmentDepositReadout = z.infer<typeof garmentDepositReadoutSchema>;

/** A located damage mark. */
export const garmentDamageReadoutSchema = z.object({
  id: z.string(),
  kind: z.enum(garmentDamageKinds).catch("scuff"),
  partId: z.string(),
  label: textOr(""),
  severity: z.enum(garmentDegreeBands).nullable().catch(null),
});
export type GarmentDamageReadout = z.infer<typeof garmentDamageReadoutSchema>;

/** One worn garment's presentation controls, the coverage they produce, and its condition. */
export const garmentReadoutSchema = z.object({
  garmentId: z.string(),
  name: textOr("garment"),
  locus: textOr("worn"),
  controls: z.array(garmentPartControlSchema).catch([]),
  covers: z.array(z.string()).catch([]),
  dropped: z.array(z.string()).catch([]),
  condition: garmentConditionBandsSchema,
  /** Channels currently off their neutral band — the "worth showing" subset. */
  notableChannels: z.array(z.enum(garmentConditionKeys)).catch([]),
  conditionParts: z.array(garmentPartConditionSchema).catch([]),
  deposits: z.array(garmentDepositReadoutSchema).catch([]),
  damage: z.array(garmentDamageReadoutSchema).catch([]),
});
export type GarmentReadout = z.infer<typeof garmentReadoutSchema>;

/** Light chat-state snapshot for the strip, premise bar, and state tools. */
export const chatStateSnapshotSchema = z.object({
  meters: z.record(z.string(), z.number()).catch({}),
  // The meters through the one derived-read path (energy read against sleep
  // pressure) — what the strip's chips read. The stored `meters` stay what the
  // Character sheet edits.
  meterReads: z.record(z.string(), z.number()).catch({}),
  // The read path's sleep context, so the state tools can re-read edited meters.
  lastSleepEndedAtMinutes: z.number().nullable().catch(null),
  regard: z.number().catch(0),
  familiarity: z.number().catch(0),
  regardBand: z
    .object({ id: z.string(), label: z.string() })
    .catch({ id: "neutral", label: "Neutral" }),
  familiarityBand: z
    .object({ id: z.string(), label: z.string() })
    .catch({ id: "strangers", label: "Strangers" }),
  relationship: relationshipTextureSchema.catch({
    kind: "",
    history: "",
    presented: undefined,
    looming: false,
  }),
  emotion: z
    .object({
      label: emotionLabelSchema,
      intensity: z.number().min(0).max(1).catch(0),
    })
    .catch({ label: "neutral", intensity: 0 }),
  conditions: z.array(activeConditionSchema).catch([]),
  mindNote: textOr(""),
  premise: textOr(""),
  lastPulseTrace: chatPulseTraceSchema.catch(() => ({
    concept: null,
    valence: null,
    regardDelta: 0,
    moodDelta: 0,
    arousalDelta: 0,
    hygieneDelta: 0,
    intimateScene: null,
    changed: [],
    feeling: null,
    regardScale: 1,
    sentPhoto: false,
    degraded: false,
  })),
  clockMinutes: z.number().catch(0),
  // The story-calendar anchor — the clock card formats clockMinutes against it;
  // degraded default matches CHAT_DEFAULT_CALENDAR_START.
  calendarStart: calendarStartSchema.catch({
    year: 2024,
    month: 1,
    day: 1,
    hour: 8,
    minute: 0,
  }),
  // Sim-routed chats (R3 slice 4 + R5 calendar, ruling 17): the linked world's
  // clock — storySecond plus the world's calendar anchor (null anchor = "Day N"
  // display). The chip/card/skips read THIS instead of clockMinutes; null for
  // legacy chats.
  simClock: z
    .object({
      storySecond: z.number().catch(0),
      calendarStart: z
        .object({ year: z.number(), month: z.number(), day: z.number() })
        .nullable()
        .catch(null),
    })
    .nullable()
    .catch(null),
  // False ⇒ a seed-on-read (no row yet); the chat strip then previews the authored
  // Starting Relationship. Defaults true so a missing flag shows the stored disposition.
  persisted: z.boolean().catch(true),
  // Equipped library item ids and the active preset — the Character sheet's wardrobe editor.
  // `outfit` is retained historical text; reads leave it empty. Coverage comes from the equipped set.
  wornItemIds: z.array(z.string()).catch([]),
  wardrobeKnown: z.boolean().optional().catch(undefined),
  outfitPresetId: textOr(""),
  outfit: textOr(""),
  // Rendered phrase of the equipped items, for the read-only strip chip.
  outfitLabel: textOr(""),
  outfitExposed: z.boolean().catch(false),
  /** The presentation graph for this member's worn garments. */
  garments: z.array(garmentReadoutSchema).catch([]),
  /** Garment operations this save REJECTED, with their stable codes — the sheet's diagnostics row. */
  garmentDiagnostics: z
    .array(z.object({ code: z.string(), message: textOr("") }))
    .catch([]),
  /** Who the player is here + what they're wearing — chat-wide. */
  playerState: chatPlayerStateSchema.catch(() => emptyChatPlayerState()),
  activeSocialCards: z.array(socialReactionCardSchema).catch([]),
  // Meter bands last surfaced as a "just shifted" beat — for the state-tools
  // "State → narration" debug readout.
  surfacedCues: z.record(z.string(), z.string()).catch({}),
  // Persisted narrative attribute overlays + the last-turn RAG debug trace — both
  // surfaced to the chat inspector in the state-tools modal.
  attributeOverlays: z.array(attributeValueSchema).catch([]),
  // The degraded default is the schema's OWN empty value (docs/resilience.md §1:
  // "fallbacks are schema defaults, defined next to the schema") — a hand-written
  // literal here drifted every time a trace field was added.
  lastMemoryTrace: chatMemoryTraceSchema.catch(() => emptyChatMemoryTrace()),
  // The character's unfinished business — shown in the relationship panel and
  // driving the hub's "has something to say" marker.
  openLoops: z.array(z.string()).catch([]),
  // The live next-turn RAG queries column (not the trace) — editable in the state tools.
  memoryQueries: z.array(z.string()).catch([]),
  // Auto scene-generation mode (slice 9): "off" | "milestones" (the scenario modal's toggle).
  sceneAuto: z.string().catch("off"),
  // Scene-image model pick (the scene strip's save-on-select dropdown).
  // Registry model id; an unknown/legacy value degrades to the scene default at render.
  sceneModel: z.string().catch(""),
  // Recurring named side characters — the Supporting Cast panel's data.
  supportingCast: supportingCastSchema.catch([]),
  // Emotional weather: the persistent feeling + bruise —
  // read by the reply-pacing hold and shown in the state tools. Degrades to empty.
  feeling: z
    .object({
      current: z
        .object({ label: z.string(), intensity: z.number(), cause: z.string() })
        .nullable()
        .catch(null),
      bruise: z.object({ remaining: z.number() }).nullable().catch(null),
    })
    .catch({ current: null, bruise: null }),
});
export type ChatStateSnapshot = z.infer<typeof chatStateSnapshotSchema>;
/**
 * A partial edit applied by the premise Save or the state-tools modal, extended
 * to inspector-grade coverage.
 */
export interface ChatStateEdit {
  premise?: string;
  regard?: number;
  familiarity?: number;
  relationship?: RelationshipTexture;
  mindNote?: string;
  meters?: Record<string, number>;
  conditions?: ActiveCondition[];
  /** Structured worn item-definition ids — the sheet's equip editor. */
  wornItemIds?: string[];
  /** The active outfit preset id — the sheet's preset switcher. */
  outfitPresetId?: string;
  /** Typed garment operations — the sheet's presentation controls. */
  garmentOperations?: GarmentOperation[];
  /** Who the player is here + what they're wearing — the "Playing as" pick. */
  playerState?: ChatPlayerState;
  activeSocialCards?: SocialReactionCard[];
  openLoops?: string[];
  memoryQueries?: string[];
  surfacedCues?: Record<string, string>;
  attributeOverlays?: AttributeValue[];
  sceneAuto?: "off" | "milestones";
  /** Registry model id from the scene picker. */
  sceneModel?: string;
  /** Recurring named side characters — whole-list replacement. */
  supportingCast?: SupportingCastMember[];
  /** The story-calendar anchor — the clock card's editor. */
  calendarStart?: CalendarStart;
  /** Where an away member is — author-correctable phrase. */
  whereabouts?: string;
}
