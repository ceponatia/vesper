import { describe, expect, it } from "vitest";
import { integrationWorkerAttestation, type IntegrationWorkerInput } from "./integration-mode";

const ROOT = "/repo";
const FILE = "apps/web/src/server/api/authz-matrix.int.test.ts";

function input(env: Record<string, string | undefined>, strictDatabase = true): IntegrationWorkerInput {
  return { env: { AI_FAKE: "1", ...env }, testPath: `${ROOT}/${FILE}`, cwd: ROOT, strictDatabase };
}

describe("integrationWorkerAttestation", () => {
  it("leaves loose developer runs unattested", () => {
    expect(integrationWorkerAttestation(input({}, false))).toBeUndefined();
  });

  it("attests a strict worker", () => {
    expect(integrationWorkerAttestation(input({}))).toEqual({ file: FILE, strictDatabase: true, fakeProviders: true });
  });

  it.each<[string, Record<string, string | undefined>]>([
    ["without AI_FAKE", { AI_FAKE: undefined }],
    ["with a provider credential", { OPENROUTER_API_KEY: "sk-live" }],
    ["with an image-provider credential", { FAL_API_KEY: "fal-live" }],
  ])("fails a strict worker %s", (_label, change) => {
    expect(() => integrationWorkerAttestation(input(change))).toThrow(/fake-provider setup/);
  });

  it("fails a strict worker that cannot name its suite", () => {
    expect(() => integrationWorkerAttestation({ ...input({}), testPath: undefined })).toThrow(/cannot name the suite/);
  });
});
