import { beforeEach, expect } from "vitest";
import { INTEGRATION_ATTESTATION_META_KEY, integrationWorkerAttestation, requireIntegrationDb } from "./integration-mode";

/**
 * `app-int` setup, after `apps/web/src/test/setup.ts` (which forces the fake
 * providers). Runs ahead of every integration suite's own imports, so a worker
 * whose strict CI environment lacks database or fake-provider protections
 * fails that suite's collection before any fixture or production module loads.
 * Strict workers stamp each test with their attestation. Loose developer runs
 * retain their normal self-skip behavior without evidence metadata.
 */
const attestation = integrationWorkerAttestation({
  env: process.env,
  testPath: expect.getState().testPath,
  cwd: process.cwd(),
  strictDatabase: requireIntegrationDb(),
});

if (attestation !== undefined) {
  beforeEach(({ task }) => {
    Object.assign(task.meta, { [INTEGRATION_ATTESTATION_META_KEY]: attestation });
  });
}
