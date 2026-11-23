import { readFileSync } from "node:fs";
import path from "node:path";
import { parseCLI } from "vitest/node";
import { describe, expect, it } from "vitest";
import {
  INTEGRATION_DATABASE_NAME,
  buildChildEnv,
  buildVitestArgs,
  checkPlan,
  databaseTarget,
  describeEnvironment,
  parseLauncherArgs,
  parseShard,
} from "./ci-integration.mjs";

const ROOT = process.cwd();

describe("launcher arguments", () => {
  it("accepts a shard", () => {
    expect(parseLauncherArgs(["--shard=2/2"])).toEqual({ shard: { index: 2, count: 2 }, out: "integration-evidence" });
    expect(parseLauncherArgs([]).shard).toEqual({ index: 1, count: 1 });
  });

  it.each<[string, string[], RegExp]>([
    ["a retired mode", ["--mode=strict"], /Unknown option/],
    ["a narrowing filter", ["apps/web/src/server/api"], /Unexpected argument/],
    ["the checkout root", ["--out=."], /relative directory/],
    ["an absolute evidence directory", ["--out=/tmp/evidence"], /relative directory/],
    ["an escaping evidence directory", ["--out=../evidence"], /relative directory/],
  ])("rejects %s", (_label, argv, message) => {
    expect(() => parseLauncherArgs(argv)).toThrow(message);
  });

  it.each([["0/2"], ["3/2"], ["1-2"], ["1/17"], [""], ["1/2/3"]])("rejects the shard %j", (text) => {
    expect(() => parseShard(text)).toThrow(/--shard/);
  });
});

describe("database target", () => {
  it("names the one disposable database without recording credentials", () => {
    expect(databaseTarget("postgresql://vesper:secret@localhost:5435")).toEqual({
      adminUrl: "postgresql://vesper:secret@localhost:5435/postgres",
      url: `postgresql://vesper:secret@localhost:5435/${INTEGRATION_DATABASE_NAME}`,
      name: INTEGRATION_DATABASE_NAME,
      host: "localhost:5435",
    });
  });

  it.each<[string, string, RegExp]>([
    ["a remote host", "postgresql://u:p@db.example.neon.tech", /non-local/],
    ["a URL that already names a database", "postgresql://u:p@localhost:5435/vesper_dev", /must not name a database/],
    ["a non-postgres URL", "mysql://u:p@localhost:3306", /postgres URL/],
    ["garbage", "not a url", /not a valid URL/],
  ])("refuses %s", (_label, server, message) => {
    expect(() => databaseTarget(server)).toThrow(message);
  });
});

describe("Vitest invocation", () => {
  const args = buildVitestArgs({ shard: { index: 1, count: 2 }, reportFile: "/tmp/report.json", passWithNoTests: false });

  it("passes the complete project and shard as options, with no separator or filter", () => {
    expect(args).not.toContain("--");
    const { filter, options } = parseCLI(["vitest", ...args.slice(2)]);
    expect(filter).toEqual([]);
    expect([options.project ?? []].flat()).toEqual(["app-int"]);
    expect(options.shard).toBe("1/2");
    expect(options.fileParallelism).toBe(false);
  });

  it("allows an empty shard only when the whole inventory is smaller than the shard count", () => {
    expect(buildVitestArgs({ shard: { index: 2, count: 2 }, reportFile: "r.json", passWithNoTests: true })).toContain("--passWithNoTests");
  });

  it("runs one full-inventory batch from each workflow shard", () => {
    const workflow = readFileSync(path.join(ROOT, ".github/workflows/ci.yml"), "utf8");
    expect(workflow).toContain("name: integration (${{ matrix.shard }}/2)");
    expect(workflow).toContain("shard: [1, 2]");
    expect(workflow).toContain("INTEGRATION_SHARDS: 2");
    expect(workflow).toContain("node scripts/ci-integration.mjs --shard=${{ matrix.shard }}/${{ env.INTEGRATION_SHARDS }}");
    expect(workflow).not.toContain("--mode=");
  });
});

describe("child environment", () => {
  const base = { PATH: "/usr/bin", NODE_ENV: "production", DATABASE_URL: "postgresql://someone@prod.example/vesper" };

  it("sets strict database probes without mutating the parent environment", () => {
    const env = buildChildEnv(base, { databaseUrl: `postgresql://u:p@localhost:5435/${INTEGRATION_DATABASE_NAME}` });
    expect(env).not.toHaveProperty("NODE_ENV");
    expect(env).toMatchObject({ PATH: "/usr/bin", REQUIRE_INTEGRATION_DB: "true", DATABASE_URL: `postgresql://u:p@localhost:5435/${INTEGRATION_DATABASE_NAME}` });
    expect(describeEnvironment(env)).toEqual({ requireIntegrationDb: true });
    expect(base).toEqual({ PATH: "/usr/bin", NODE_ENV: "production", DATABASE_URL: "postgresql://someone@prod.example/vesper" });
  });
});

describe("plan cross-check", () => {
  const census = { universe: ["apps/web/src/a.int.test.ts", "apps/web/src/b.int.test.ts", "scripts/c.int.test.ts"] };
  const plan = { files: census.universe, shardFiles: ["scripts/c.int.test.ts"] };
  const shard = { index: 1, count: 2 };

  it("accepts a plan that agrees with the census", () => {
    expect(checkPlan({ census, plan, shard })).toEqual([]);
  });

  it.each<[string, { files?: string[]; shardFiles?: string[] }, RegExp]>([
    ["an undiscovered tracked suite", { files: ["apps/web/src/a.int.test.ts", "scripts/c.int.test.ts"] }, /not discovered by Vitest/],
    ["an untracked discovered file", { files: [...census.universe, "apps/web/src/stray.int.test.ts"] }, /untracked or unexpected/],
    ["a shard file outside the inventory", { shardFiles: ["apps/web/src/stray.int.test.ts"] }, /outside the integration inventory/],
    ["a duplicated plan entry", { shardFiles: ["scripts/c.int.test.ts", "scripts/c.int.test.ts"] }, /more than once/],
  ])("rejects %s", (_label, change, problem) => {
    expect(checkPlan({ census, plan: { files: change.files ?? census.universe, shardFiles: change.shardFiles ?? plan.shardFiles }, shard }).join("\n")).toMatch(problem);
  });
});
