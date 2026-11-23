export interface IntegrationCensus {
  universe: string[];
  misplaced: string[];
  problems: string[];
  policyHash: string;
  universeHash: string;
}

export declare const POLICY_VERSION: number;
export declare const APPLICATION_INTEGRATION_ROOTS: readonly string[];
export declare const APPLICATION_INTEGRATION_SUFFIX: ".int.test.ts";
export declare const APPLICATION_INTEGRATION_INCLUDE: readonly string[];
export function isApplicationIntegrationPath(file: unknown): boolean;
export function looksLikeIntegrationTest(file: string): boolean;
export function isPackageOwnedPath(file: string): boolean;
export function reconcileTrackedIntegrationFiles(tracked: readonly string[]): { universe: string[]; misplaced: string[] };
export function policyHash(): string;
export function inventoryHash(files: readonly string[]): string;
export function trackedFiles(cwd: string): string[];
export function integrationCensus(tracked: readonly string[]): IntegrationCensus;
export function repositoryRoot(): string;
