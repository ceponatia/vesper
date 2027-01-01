import type { IntimateMoment } from "@vesper/simulation-core/intimate";
import { attributeRegistry, resolveAttributes } from "@/contracts/attributes";
import { conditionKey, isConditionExpired } from "@/contracts/conditions/condition";
import { meterStateCue } from "@/contracts/meters/registry";
import { STRESS_HIGH, STRESS_LOW, VALENCE_LOW } from "@/contracts/mood/projection";
import { resolveTraits, traitRegistry } from "@/contracts/personality/traits";
import { familiarityBandById, regardBandById, regardBandForValue } from "@/contracts/relationships/bands";
import { realizeBody, type RealizedBody } from "@/contracts/species/realize";
import { CHAT_INTIMATE_AROUSAL_AT } from "@/contracts/turns/chat-intimacy";
import type { CharacterProfile } from "@/contracts/world/profile";
import { chatMeterReads } from "../chat-state/readout";
import { CHAT_ASLEEP_CONDITION_LABEL } from "../chat-state/time";
import type { ChatScenario, ChatState } from "../chat-state/types";
import type { ResolvedChatWardrobe } from "../chat-wardrobe";

export interface ChatIntimateFacts {
  traits: IntimateMoment["traits"];
  relationship?: "close" | "hostile";
  mood?: "relaxed" | "distressed";
  tired: boolean;
  aroused: boolean;
  occupied: boolean;
  feetBare: boolean;
  scent?: string;
}

const traitIds = {
  confidence: "temperament.confidence",
  guardedness: "social.guardedness",
  dominance: "social.dominance",
  inhibition: "intimate.inhibition",
  composure: "temperament.composure",
  warmth: "temperament.warmth",
  agreeableness: "social.agreeableness",
  libido: "intimate.libido",
  playfulness: "social.playfulness",
  directness: "social.directness",
} satisfies Record<keyof IntimateMoment["traits"], string>;

const unavailableConditionLabels: ReadonlySet<string> = new Set([
  CHAT_ASLEEP_CONDITION_LABEL,
  "unconscious",
  "incapacitated",
  "passed out",
  "drunk",
  "restrained",
  "immobilized",
]);
const footScentId = "feet.smell";

function authoredFootScent(profile: CharacterProfile, body: RealizedBody): string | undefined {
  const definition = attributeRegistry.byId(footScentId);
  if (!definition || !body.isAttributeApplicable(definition)) return undefined;

  // Only the saved profile baseline can supply scent. Chat overlays, condition
  // effects, preference and hygiene never establish a physical scent.
  const authored = profile.attributes.filter((attribute) => attribute.id === footScentId
    && (attribute.source === "manual" || attribute.source === "creation" || attribute.source === "base"));
  const value = resolveAttributes(authored, [])[0]?.value;
  if (typeof value !== "string" || value === "odorless" || !body.allowedValuesFor(definition)?.includes(value)) {
    return undefined;
  }
  return value;
}

/** Read one participant's facts after drift. The caller owns pair-specific scene conflicts and permissions. */
export function chatIntimateFacts({ profile, state, scenario, wardrobe }: {
  profile: CharacterProfile;
  state: ChatState;
  scenario: ChatScenario;
  wardrobe: ResolvedChatWardrobe;
}): ChatIntimateFacts {
  const traits: ChatIntimateFacts["traits"] = {};
  const effectiveTraits = resolveTraits(profile.traits, state.traitOverlays);
  for (const key of Object.keys(traitIds) as (keyof typeof traitIds)[]) {
    const id = traitIds[key];
    const parsed = traitRegistry.parseValue(id, effectiveTraits.find((trait) => trait.id === id)?.value);
    if (parsed.ok) traits[key] = parsed.value;
  }

  // D-508 tuning: "close" needs both regard and familiarity, while hostility
  // needs only the feeling axis. For mood, reuse the existing valence/stress
  // cuts, with distress winning and relaxation requiring that the body is rested.
  const closeRegard = regardBandById("close")?.min ?? Infinity;
  const familiar = familiarityBandById("familiar")?.min ?? Infinity;
  const relationship = regardBandForValue(state.regard).id === "hostile" ? "hostile"
    : state.regard >= closeRegard && state.familiarity >= familiar ? "close" : undefined;
  const meters = chatMeterReads(state, scenario, profile);
  const energyBand = meterStateCue("energy", meters.energy ?? Number.NaN)?.pipLabel;
  const tired = energyBand === "tired" || energyBand === "exhausted";
  const distressed = (meters.mood ?? 0.5) < VALENCE_LOW || (meters.stress ?? 0) >= STRESS_HIGH;
  const relaxed = meters.mood !== undefined && meters.mood >= VALENCE_LOW
    && meters.stress !== undefined && meters.stress <= STRESS_LOW && !tired
    && Number.isFinite(meters.energy);
  const mood = distressed ? "distressed" : relaxed ? "relaxed" : undefined;

  // Conditions are standing body claims. A schedule or a narrated action
  // doesn't establish incapacity. Treat the existing drunk band as impairment
  // for this choice; its registry cue already describes impaired judgment.
  const occupied = state.presence === "away"
    || meterStateCue("intoxication", meters.intoxication ?? Number.NaN)?.pipLabel === "drunk"
    || state.conditions.some((condition) => condition.startedAtMinutes <= scenario.clockMinutes
      && !isConditionExpired(condition, scenario.clockMinutes)
      && unavailableConditionLabels.has(conditionKey(condition)));

  const body = realizeBody(profile);
  // The wardrobe verdict already accounts for sheer and partial footwear.
  const feetBare = wardrobe.worn !== undefined && !wardrobe.unreliable
    && wardrobe.exposure.feet === "bare" && body.isLocationPresent("feet");
  const scent = feetBare ? authoredFootScent(profile, body) : undefined;
  return {
    traits,
    tired,
    occupied,
    feetBare,
    aroused: (meters.arousal ?? 0) >= CHAT_INTIMATE_AROUSAL_AT,
    ...(relationship === undefined ? {} : { relationship }),
    ...(mood === undefined ? {} : { mood }),
    ...(scent === undefined ? {} : { scent }),
  };
}
