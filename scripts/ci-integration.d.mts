export interface Shard {
  index: number;
  count: number;
}

export interface LauncherOptions {
  shard: Shard;
  out: string;
}

export interface DatabaseTarget {
  adminUrl: string;
  url: string;
  name: string;
  host: string;
}

export interface IntegrationPlan {
  files: string[];
  shardFiles: string[];
}

export interface RecordedEnvironment {
  requireIntegrationDb: boolean;
}

export declare const EVIDENCE_SCHEMA: "vesper.integration-evidence";
export declare const EVIDENCE_VERSION: number;
export declare const MAX_SHARDS: number;
export declare const DEFAULT_OUT_DIR: string;
export declare const DEFAULT_DATABASE_SERVER: string;
export declare const INTEGRATION_DATABASE_NAME: "vesper_ci_integration";
export function parseShard(text: string | undefined): Shard;
export function parseLauncherArgs(argv: string[]): LauncherOptions;
export function databaseTarget(serverUrl: string, name?: string): DatabaseTarget;
export function buildVitestArgs(input: { shard: Shard; reportFile: string; passWithNoTests: boolean }): string[];
export function buildChildEnv(baseEnv: Record<string, string | undefined>, input: { databaseUrl: string }): Record<string, string | undefined>;
export function describeEnvironment(env: Record<string, string | undefined>): RecordedEnvironment;
export function listDifference(expected: readonly string[], actual: readonly string[]): { missing: string[]; unexpected: string[] };
export function checkPlan(input: { census: { universe: string[] }; plan: IntegrationPlan; shard: Shard }): string[];
