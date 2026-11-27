import { describe, expect, it } from "vitest";
import {
  APPLICATION_INTEGRATION_INCLUDE,
  integrationCensus,
  inventoryHash,
  isApplicationIntegrationPath,
  policyHash,
  reconcileTrackedIntegrationFiles,
  trackedFiles,
} from "./integration-policy.mjs";

const TRACKED = [
  "apps/web/src/server/api/authz-matrix.int.test.ts",
  "apps/web/src/server/engine/simulation/space-store.int.test.ts",
  "apps/web/src/app/api/chats/[chatId]/sim-routing.int.test.ts",
  "scripts/trial/romantic-contact/driver.int.test.ts",
  "apps/web/src/server/api/quota.test.ts",
  "packages/simulation-core/src/lib/space.test.ts",
  "docs/testing.md",
];

describe("integration inventory", () => {
  it("uses the application roots and suffix as the complete project include", () => {
    expect(APPLICATION_INTEGRATION_INCLUDE).toEqual(["apps/web/src/**/*.int.test.ts", "scripts/**/*.int.test.ts"]);
    expect(isApplicationIntegrationPath("apps/web/src/server/a.int.test.ts")).toBe(true);
    expect(isApplicationIntegrationPath("packages/core/src/a.int.test.ts")).toBe(false);
  });

  it("reconciles tracked files and ignores package-owned and pure tests", () => {
    expect(reconcileTrackedIntegrationFiles(TRACKED)).toEqual({
      universe: [
        "apps/web/src/app/api/chats/[chatId]/sim-routing.int.test.ts",
        "apps/web/src/server/api/authz-matrix.int.test.ts",
        "apps/web/src/server/engine/simulation/space-store.int.test.ts",
        "scripts/trial/romantic-contact/driver.int.test.ts",
      ],
      misplaced: [],
    });
  });

  it("flags integration-looking files that the application gate would never run", () => {
    expect(reconcileTrackedIntegrationFiles([
      "apps/web/src/server/api/x.int.test.tsx",
      "apps/web/src/server/api/y.int.spec.ts",
      "apps/web/test/z.int.test.ts",
      "packages/image-system/src/core/w.int.test.ts",
    ]).misplaced).toEqual(["apps/web/src/server/api/x.int.test.tsx", "apps/web/src/server/api/y.int.spec.ts", "apps/web/test/z.int.test.ts"]);
  });

  it("admits newly added suites under either application root without a list", () => {
    const census = integrationCensus([...TRACKED, "apps/web/src/server/brand-new/feature.int.test.ts", "scripts/brand-new.int.test.ts"]);
    expect(census.problems).toEqual([]);
    expect(census.universe).toContain("apps/web/src/server/brand-new/feature.int.test.ts");
    expect(census.universe).toContain("scripts/brand-new.int.test.ts");
  });

  it("records an empty universe as a policy problem", () => {
    expect(integrationCensus([]).problems).toEqual(["the application integration universe is empty"]);
  });

  it("hashes the stable inventory policy and the order-insensitive file identity", () => {
    expect(policyHash()).toBe(policyHash());
    expect(inventoryHash(["a", "b"])).toBe(inventoryHash(["b", "a"]));
  });
});

describe("the checked-in policy against this checkout", () => {
  const census = integrationCensus(trackedFiles(process.cwd()));

  it("reconciles every tracked application integration suite with no problems", () => {
    expect(census.problems).toEqual([]);
    expect(census.universe.length).toBeGreaterThan(0);
  });
});
