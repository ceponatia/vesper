import { DEEPSEEK_V41_FLASH_ID } from "./agent-models";

/**
 * Curated narrator model options: one pure list shared by the client's chat
 * model dropdown (components/chat/chat-conversation-menu.tsx,
 * components/characters/character-chat.tsx) and the server's
 * narrativeModelId resolver default (server/ai/provider.ts). The planned BYOK
 * feature replaces this static list with a live-queried catalog; until then,
 * adding a narrator is one entry here.
 *
 * ## Which upstream serves a row
 *
 * Most ids are OpenRouter model slugs (`vendor/model`) and carry no `provider`
 * field. A row that names a different upstream sets one, and the model gateway
 * (`server/ai/provider.ts` → `textModel`) routes on it. **Only the narrator list
 * is multi-provider** — agents, the scene composer, embeddings, and vision stay
 * OpenRouter-only, because narration is the one leg whose quality justifies a
 * second key.
 *
 * A 2026-08-17 probe rejected three candidate second providers on measurements:
 * Civitai's LLM route is an OpenRouter proxy in disguise (it answers
 * `sao10k/l3.3-euryale-70b` with an OpenRouter `gen-…` id while its own
 * `urn:air:` models 500); Replicate's RP deployments are raw-prompt llama.cpp
 * cogs that measured 31s of prefill on a 12K-token prompt on top of a ~57s cold
 * boot; and the Hugging Face merges are weights rather than endpoints, with HF's
 * router serving only 8K-context Llama-3 8Bs — smaller than this app's ~9K-token
 * narrator system prompt. Featherless (below) is the one that passed, and it is
 * why `provider` exists at all.
 */

/** The upstream that serves a narrator id. Absent on an option ⇒ `"openrouter"`. */
export type NarrativeModelProvider = "openrouter" | "featherless";

export interface NarrativeModelOption {
  /**
   * The model id as its own upstream spells it — an OpenRouter slug
   * ("aion-labs/aion-2.0") or a Featherless/Hugging Face repo path
   * ("DavidAU/Qwen3.6-…"). Persisted verbatim on chats and characters, so it is
   * also the id the resolvers curate against; ids are unique across providers
   * (`narrative-models.test.ts` enforces it), which is what lets one id name one
   * upstream without a prefix.
   */
  id: string;
  /** Human label for the dropdown. */
  label: string;
  /** Which upstream serves {@link id}. Omit for OpenRouter — the default for every legacy row. */
  provider?: NarrativeModelProvider;
}

export const NARRATIVE_MODELS: readonly NarrativeModelOption[] = [
  // ## The proven rows — the two lane defaults and the frontier/general models
  // that have carried narration to date. Order matters only here: the defaults
  // sit first so the dropdown opens on familiar ground.
  // Aion 3.5 is the chat default (owner ruling 2026-10-02, #699). Same OpenRouter
  // lane and lab as Aion 3.0 — a GLM-based multi-model RP system on one AionLabs
  // endpoint, 262K context, $3/$6 per M — and the first Aion whose OpenRouter record
  // documents `reasoning_effort`. Its reasoning knob lives with the other narrators'
  // in `NARRATOR_REASONING` (server/ai/provider.ts).
  { id: "aion-labs/aion-3.5", label: "Aion 3.5" },
  { id: "aion-labs/aion-2.0", label: "Aion 2.0" },
  // Aion 3.0 additionally advertises OpenRouter `tools`/`tool_choice` +
  // `response_format` — a candidate tool/agent model to test later (see
  // docs/getting-started.md §Environment "Tool-model candidate").
  { id: "aion-labs/aion-3.0", label: "Aion 3.0" },
  { id: "aion-labs/aion-3.0-mini", label: "Aion 3.0 Mini" },
  { id: DEEPSEEK_V41_FLASH_ID, label: "DeepSeek V4.1 Flash" },
  { id: "z-ai/glm-5.4", label: "GLM 5.4" },
  { id: "qwen/qwen4-35b-a3b", label: "Qwen4 35B A3B" },
  { id: "google/gemini-3.5-flash", label: "Gemini 3.5 Flash" },
  // Owner ask, 2026-07-21.
  { id: "x-ai/grok-4.5", label: "Grok 4.5" },

  // ## The RP/low-refusal test bench (added 2026-08-17)
  //
  // Community narration fine-tunes, one per lane rather than several per family,
  // so a comparison run varies the thing being tested instead of the checkpoint.
  // Every row is a hosted OpenRouter slug — no new provider, key or transport.
  // None is proven on this repo's prompt yet; promotion to either default needs a
  // recorded verdict the way the composer's did.
  //
  // A `(32K)` label marks the rows whose context window is the binding constraint
  // rather than a comfortable ceiling: the built narrator system prompt alone runs
  // ~9K tokens, and the chat lane adds CHARACTER_CHAT_HISTORY_TURNS (40) exchanges
  // of verbatim history on top. Typical chats land near 17K, so these hold — but a
  // verbose long-running chat can overflow them, which the unmarked 65K–1M rows
  // will not.

  // Large RP specialists. Euryale is the strongest established creative-roleplay
  // line; both versions are listed because v2.2→v2.3 is a genuine A/B (different
  // Llama base, different unalignment mix) rather than a strict upgrade.
  { id: "sao10k/l3.3-euryale-70b", label: "Euryale 70B (L3.3)" },
  { id: "sao10k/l3.1-euryale-70b", label: "Euryale 70B (L3.1)" },
  // Prose specialist: Qwen2.5-72B tuned specifically to imitate Claude Sonnet/Opus
  // prose. The most expensive row on the bench ($3/$5 per M) — sample it, don't
  // soak it.
  { id: "anthracite-org/magnum-v4-72b", label: "Magnum v4 72B (32K)" },

  // Mid-size uncensored RP — the size class most likely to win on cost×quality if
  // the simulation layer really is doing the thinking for the narrator.
  { id: "thedrummer/cydonia-24b-v4.1", label: "Cydonia 24B" },
  { id: "thedrummer/skyfall-36b-v2", label: "Skyfall 36B (32K)" },
  // Explicitly anti-"slop" tuning — the repetition/stock-phrase axis ("a shiver
  // runs down…", "the air is thick…") that a long chat exposes worst.
  { id: "thedrummer/unslopnemo-12b", label: "UnslopNemo 12B" },
  { id: "thedrummer/rocinante-12b", label: "Rocinante 12B" },

  // Low-refusal control. Dolphin lineage on Mistral Small 24B: permissive without
  // being RP-tuned, so it separates "refuses less" from "narrates better".
  { id: "cognitivecomputations/dolphin-mistral-24b-venice-edition", label: "Venice Uncensored 24B" },
  // Small RP specialist, same lab as the current defaults. Tops the character
  // portion of RPBench-Auto; the 8B rung of the "does size matter here?" question.
  { id: "aion-labs/aion-rp-llama-3.1-8b", label: "Aion-RP 8B (32K)" },
  // Instruction-obedience control, and the cheapest capable row on the bench
  // ($0.13/$0.40 per M). Not narration-tuned on purpose: it measures how much of
  // the result is the fine-tune versus Vesper's own prompt and state contract.
  { id: "nousresearch/hermes-4-70b", label: "Hermes 4 70B" },
  // Modern dialogue-first RP model on a non-Llama, non-Mistral backbone — the
  // architectural outlier that keeps the bench from being one family in wigs.
  { id: "minimax/minimax-m2-her", label: "MiniMax M2-her" },

  // ## Featherless rows (first added 2026-08-17) — served by FEATHERLESS_API_TOKEN
  //
  // Featherless serves community Hugging Face merges that no OpenRouter vendor
  // hosts, over an OpenAI-compatible endpoint. Every row is checked against
  // `GET /v1/models` before it is added — a catalog page on the website is NOT
  // evidence the API serves it, and an id that is merely published answers
  // `400 model_not_deployed` on every turn (two candidates were rejected this way
  // on 2026-08-17). Measured through the production narrator seam
  // (`pnpm probe:featherless-narrator`, PROBE_MODEL=<id>) before each row is added:
  // the model is on-plan, streams `[Name]` speaker tags correctly, and returns
  // coherent scene prose. Two operational facts hold for EVERY row here:
  //
  // - **They cold-start.** The first call to an idle model fails while Featherless loads
  //   the weights (503 `capacity_exhausted`, or an error frame on a 200). It surfaces
  //   after ~14s as a `provider_error` reply failure quoting the vendor's "temporarily
  //   at capacity" wording; the next send usually lands on a warm model. It is NOT an
  //   empty reply, and the hidden retry below deliberately does not cover it. Each model
  //   warms independently, so a second row is a second cold start, not a shared one.
  // - **Nothing here is configured by family.** Thinking suppression, the sampler
  //   baseline and the hidden empty-reply retry are an exact-model ADAPTER in
  //   `@vesper/text-models`, resolved once at the model gateway
  //   (server/ai/model-adapters.ts) and earned by that id's own probe. A row with no
  //   adapter is asked exactly the way every OpenRouter narrator is asked.
  //
  // What is NOT shared is whether a row thinks. The two DavidAU rows below are thinking
  // models asked with thinking OFF: left alone each spends ~1,100–1,300 tokens of chain
  // before any prose, which misses the chat lane's first-token budget AND, under a
  // bounded output budget, returns an empty reply. Their adapter suppresses the
  // chain and applies the merges' recommended non-thinking sampling (temp 0.7 / top-p
  // 0.8 / top-k 20 / presence 1.5), after which warm calls measure 0.7–2.8s to first
  // token and 2–6s to a full reply; removing that adapter makes those rows unusable, not
  // merely slower. DarkIdol below has its own exact-model adapter and deliberately keeps
  // its short reasoning pass ON at medium effort instead of inheriting this Qwen3.6 rule.
  // The Slimaki row emits no chain at all and therefore has no adapter.
  //
  // `(32K)` is the usual context marker; see the note above the RP bench for what
  // it binds.
  {
    id: "DavidAU/Qwen3.6-27B-Fable-Fusion-711-Uncensored-Heretic-NM-DAU-MTP",
    label: "Fable Fusion 27B (32K)",
    provider: "featherless",
  },
  // The writer-tuned arm of the same comparison: same author, same Qwen3.6-27B base,
  // same FP8/32K/$1.06–2.60 economics, and the same thinking-off policy — so the two
  // differ by their merge recipe and nothing else, which is the only way the
  // comparison answers anything. Its card emphasizes instruction-following and
  // writer-oriented tuning where Fable Fusion emphasizes prose fusion.
  {
    id: "DavidAU/Qwen3.6-27B-F451-AND-TRI-Polar-Ultra-Pro-Writer-Uncensored-Heretic",
    label: "F451 Ultra Pro Writer 27B (32K)",
    provider: "featherless",
  },
  // Owner ask, 2026-08-19. A Mistral-Small-24B roleplay merge, and the first Featherless
  // row that is NOT a DavidAU Qwen3.6: it reopens a candidate this bench originally
  // dropped as unreachable, and at $0.20/$0.32 per M it is the cheapest row on
  // the whole bench, Featherless or not.
  //
  // Probed on 2026-08-19 through the production seam: eleven warm calls, every one
  // `finish_reason: "stop"` with prose and **zero** reasoning tokens — no chain to
  // suppress, so it takes no adapter, no sampler override and no hidden retry.
  // First token 0.9–1.6s on a small prompt and 5.1s behind a Vesper-sized ~8.9K-token
  // prefill; `[Name]` speaker tags land at line start with no stray bracketed names.
  // It is a bench candidate, not a promotion: no verdict has been recorded on it.
  {
    id: "Naphula/Slimaki-Tavern-24B-v1.3",
    label: "Slimaki Tavern 24B (32K)",
    provider: "featherless",
  },
  // Owner ask, 2026-09-14. Qwen3.8-27B fine-tuned specifically for cinematic RP,
  // anti-puppeteering, character consistency and narrative-state reasoning. Featherless
  // serves the checkpoint at FP8/32K even though the author documents stable use up to
  // 65,536 tokens when self-hosted, so the host is the binding context limit here.
  //
  // Unlike the DavidAU Qwen3.6 rows, DarkIdol is meant to reason briefly before prose.
  // Its exact-model adapter keeps that reasoning ON at medium effort and applies
  // the author's supported sampler settings (temperature 1.0, min-p 0.05). The author's
  // DRY sampler recommendation is not sent because Featherless does not document DRY
  // request fields; sending undocumented fields would turn a style optimization into an
  // avoidable provider-compatibility risk. This row has not yet been production-seam
  // probed, so it remains a test-bench candidate rather than a promoted default.
  {
    id: "aifeifei798/DarkIdol-Qwen3.8-27B-v1.1",
    label: "DarkIdol Qwen3.8 27B v1.1 (32K)",
    provider: "featherless",
  },
  // Owner ask, 2026-09-04. A Mistral-Small-24B merge, and the first row asked with
  // its AUTHOR's whole published profile rather than a trimmed subset. What it is
  // asked for, which half of that profile Featherless carries, and every
  // measurement behind both live in `docs/text-models/models/asmodeus-24b-v3.md`
  // — this list is the UI's option registry and owns none of it.
  //
  // One caveat belongs at this layer, because it contradicts the label: the `(32K)`
  // marker is the context, not the prompt budget. The adapter sends an explicit
  // output cap, so the usable prompt is ~31.7K; a caller that sent none would get
  // ~28.7K, because the host reserves 4,096 output tokens inside the same window.
  {
    id: "DarkArtsForge/Asmodeus-24B-v3",
    label: "Asmodeus 24B v3 (32K)",
    provider: "featherless",
  },
];

/**
 * Which upstream serves `id` — the one place the routing decision is read, by the
 * model gateway (`textModel`) and by the provider-options guards that must not send
 * an OpenRouter routing block to a non-OpenRouter endpoint.
 *
 * An id that is not on the list answers `"openrouter"`. That is the safe default
 * rather than a gap: the resolvers coerce an uncurated id to a curated default
 * before it can reach a provider, so the only callers that can reach here with an
 * unknown id are ones already holding an OpenRouter slug.
 */
export function narrativeModelProvider(id: string): NarrativeModelProvider {
  return NARRATIVE_MODELS.find((option) => option.id === id)?.provider ?? "openrouter";
}

/** The narrator used when neither the world nor the env override one. */
export const DEFAULT_NARRATIVE_MODEL_ID = "aion-labs/aion-2.0";

/**
 * The narrator the **character-chat** tab defaults to (the Chat-tab model
 * dropdown's initial value). Kept separate from the session narrator default
 * above so the two surfaces can diverge: chat runs Aion 3.5 (owner ruling
 * 2026-10-02, #699, replacing Aion 3.0), while the session default stays on
 * Aion 2.0. Must be an id in {@link NARRATIVE_MODELS} so the dropdown shows it
 * selected.
 *
 * On the regular chat lane a stored pick outranks this: a character or chat that
 * saved another curated id keeps narrating on it, so moving the default changes new
 * and unset picks only. The successor (sim-routed) lane passes no pick at all, so
 * every sim render, shadow render and deliberator call runs on this default.
 */
export const DEFAULT_CHARACTER_CHAT_MODEL_ID = "aion-labs/aion-3.5";

/** Translate retired narrator selections without keeping them visible in the picker. */
export function replaceRetiredNarratorId(id: string | null | undefined): string | null | undefined {
  switch (id) {
    case "~deepseek/deepseek-v4-flash-latest":
      return DEEPSEEK_V41_FLASH_ID;
    case "z-ai/glm-5.2":
      return "z-ai/glm-5.4";
    default:
      return id;
  }
}

/**
 * Resolve a persisted/over-the-wire character-chat model id to a curated one: a
 * known {@link NARRATIVE_MODELS} id passes through, while an empty or unrecognised
 * value (no saved pick, or an id dropped from the registry) falls back to
 * {@link DEFAULT_CHARACTER_CHAT_MODEL_ID}. Keeps the chat dropdown's `value` always
 * matching a real option and never streams a blank model to the server.
 */
export function resolveChatModelId(id: string | null | undefined): string {
  const current = replaceRetiredNarratorId(id);
  return current && NARRATIVE_MODELS.some((option) => option.id === current) ? current : DEFAULT_CHARACTER_CHAT_MODEL_ID;
}
