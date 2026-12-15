/**
 * Curated **in-session agent** model options — the non-narrator text models that
 * run during a session (the pre-narrator intake agent and the four post-turn
 * agents: simulant, archivist, continuity, director). A pure list for the
 * server's `agentModelId` resolver (server/ai/provider.ts). Ids are OpenRouter
 * slugs (`vendor/model`).
 *
 * The catalog constrains in-session selection. Authoring uses the same default
 * without a picker. Narration and the image pipeline have their own catalogs.
 */

export interface AgentModelOption {
  /** OpenRouter model id, e.g. "google/gemini-3.5-flash". */
  id: string;
  /** Human label for the dropdown. */
  label: string;
}

/** OpenRouter model id shared by the narrator and agent catalogs. */
export const DEEPSEEK_V41_FLASH_ID = "deepseek/deepseek-v4.1-flash";
export const DEFAULT_AGENT_MODEL_ID = DEEPSEEK_V41_FLASH_ID;

export const AGENT_MODELS: readonly AgentModelOption[] = [
  { id: DEEPSEEK_V41_FLASH_ID, label: "DeepSeek V4.1 Flash" },
];
