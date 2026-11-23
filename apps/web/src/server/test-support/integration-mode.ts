import path from "node:path";

/** The task-metadata key the evidence verifier reads. */
export const INTEGRATION_ATTESTATION_META_KEY = "vesperIntegration";

/** The canonical strict-database flag the CI launcher sets. */
export const REQUIRE_INTEGRATION_DB_ENV = "REQUIRE_INTEGRATION_DB";

export function requireIntegrationDb(env: Record<string, string | undefined> = process.env): boolean {
  return env[REQUIRE_INTEGRATION_DB_ENV] === "true" || env.VESPER_REQUIRE_TEST_DB === "1" || env.CI === "true";
}

export interface IntegrationAttestation {
  file: string;
  strictDatabase: true;
  fakeProviders: true;
}

export interface IntegrationWorkerInput {
  env: Record<string, string | undefined>;
  testPath: string | undefined;
  cwd: string;
  strictDatabase: boolean;
}

const PROVIDER_CREDENTIALS = ["OPENROUTER_API_KEY", "REPLICATE_API_TOKEN", "FEATHERLESS_API_TOKEN", "FAL_API_KEY", "CIVITAI_API_TOKEN"] as const;

/**
 * Attest strict CI runs before their suite imports. Loose developer runs retain
 * their database self-skip behavior and leave no evidence metadata.
 */
export function integrationWorkerAttestation(input: IntegrationWorkerInput): IntegrationAttestation | undefined {
  if (!input.strictDatabase) return undefined;
  if (input.testPath === undefined || input.testPath === "") {
    throw new Error("[integration] strict worker cannot name the suite it is about to import.");
  }
  const file = path.relative(input.cwd, input.testPath).split(path.sep).join("/");
  const fakeProviders = input.env.AI_FAKE === "1" && PROVIDER_CREDENTIALS.every((key) => input.env[key] === undefined);
  if (!fakeProviders) {
    throw new Error(`[integration] ${file}: the fake-provider setup did not run before this suite (AI_FAKE=1, provider credentials cleared).`);
  }
  return { file, strictDatabase: true, fakeProviders: true };
}
