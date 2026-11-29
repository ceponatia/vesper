import { conditionAttributeOverlays } from "@/contracts/conditions/overlays";
import { resolveAttributes } from "@/contracts/attributes/value";
import {
  appearanceBlurbCandidates,
  appearanceBlurbFingerprint,
  selectAppearanceBlurbFacts,
  type AppearanceBlurbFact,
} from "@/server/authoring/appearance-blurb-facts";
import { withholdHairAttributes } from "./sensory-sections";
import type { CharacterChatPromptInput } from "./types";

export interface SavedChatAppearance {
  readonly fingerprint: string;
  readonly blurb: string | null;
  readonly status?: "queued" | "running" | "ready" | "failed" | "empty";
  readonly failure?: "stale_inputs" | "not_dispatched" | "provider" | "budget" | "interrupted" | null;
}

export interface ChatAppearanceContext {
  readonly facts: readonly AppearanceBlurbFact[];
  readonly fingerprint: string;
  readonly reason:
    | "prepared" | "fallback_unavailable" | "fallback_changed" | "fallback_invalid" | "no_visible_facts"
    | "fallback_queued" | "fallback_running" | "fallback_failed" | "fallback_budget" | "fallback_interrupted";
  /** Live wardrobe context, never a fact passed to the background model. */
  readonly outfit: string;
  readonly blurb: string | null;
}

export function resolveChatAppearanceContext(
  input: Pick<CharacterChatPromptInput, "profile" | "state">,
  saved: SavedChatAppearance | null,
  outfitReliable = true,
): ChatAppearanceContext {
  const { profile, state } = input;
  const values = withholdHairAttributes(resolveAttributes(profile.attributes, [
    ...(state?.attributeOverlays ?? []),
    ...conditionAttributeOverlays(state?.conditions ?? []),
  ]), state?.hairOcclusion);
  const facts = selectAppearanceBlurbFacts(profile, values);
  const fingerprint = appearanceBlurbFingerprint(facts);
  const reason =
    !facts.length ? "no_visible_facts" :
    !saved ? "fallback_unavailable" :
    saved.fingerprint !== fingerprint || (saved.failure === "stale_inputs" || saved.failure === "not_dispatched") ? "fallback_changed" :
    saved.status === "queued" ? "fallback_queued" :
    saved.status === "running" ? "fallback_running" :
    saved.failure === "budget" ? "fallback_budget" :
    saved.failure === "interrupted" ? "fallback_interrupted" :
    saved.status === "failed" ? "fallback_failed" :
    !saved.blurb || !appearanceBlurbCandidates(facts).includes(saved.blurb) ? "fallback_invalid" :
    "prepared";
  return {
    facts, fingerprint, reason,
    blurb: reason === "prepared" ? saved?.blurb ?? null : null,
    outfit: outfitReliable ? state?.outfit?.trim() ?? "" : "",
  };
}

export function renderChatAppearance(context: ChatAppearanceContext): string {
  if (!context.facts.length && !context.outfit) return "";
  const hasStyle = context.facts.some(({ attributeId }) => attributeId === "hair.style");
  const text = context.blurb ?? context.facts
    .filter(({ attributeId }) => !hasStyle || attributeId !== "hair.arrangement")
    .map(({ label, phrase }) => `- ${label}: ${phrase}`).join("\n");
  const outfit = context.outfit ? `You're wearing ${context.outfit.replace(/[.!?]+$/, "")}.` : "";
  return [
    "Appearance at a glance (reference only; describe it only as relevant):",
    text,
    outfit,
  ].filter(Boolean).join("\n");
}
