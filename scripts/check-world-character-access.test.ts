import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { checkWorldCharacterAccess } from "./check-world-character-access";

const engine = "server/engine/";
const worldPlay = engine + "sim-exchange.ts";
const source = engine + "world-character-source.ts";
const importer = engine + "world-character-import.ts";
const provision = "app/api/successor-chats/route.ts";
const provisionService = engine + "simulation/successor-chats/provisioning.ts";
const confirm = "app/api/successor-chats/[chatId]/character-import/route.ts";

const fixtures: string[] = [];
function fixture(files: Record<string, string>) {
  const root = mkdtempSync(join(tmpdir(), "vesper-world-character-boundary-"));
  fixtures.push(root);
  for (const [file, contents] of Object.entries({
    "server/db/schema.ts": 'export { characters } from "./schema/library"; export { worldCharacterRevisions } from "./schema/simulation-chat";',
    "server/db/schema/library.ts": "export const characters = {};",
    "server/db/schema/simulation-chat.ts": "export const worldCharacterRevisions = {};",
    "server/db/index.ts": 'export * from "./schema"; export { db } from "./client";',
    "server/db/client.ts": "export function db() { return {}; }",
    ...files,
  })) {
    const target = join(root, "apps/web/src", file);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, contents);
  }
  return checkWorldCharacterAccess(root);
}

afterEach(() => {
  while (fixtures.length > 0) rmSync(fixtures.pop()!, { recursive: true, force: true });
});

describe("World character access boundary", () => {
  it("allows World profiles, both explicit Library entry paths and legacy-only exports on a shared barrel", () => {
    expect(fixture({
      [worldPlay]: 'import { world } from "./shared"; export const play = () => world();',
      [engine + "shared.ts"]: 'export { world, legacy } from "./world-and-legacy";',
      [engine + "world-and-legacy.ts"]: `
        import { characters, worldCharacterRevisions } from "@/server/db";
        export function world() { return worldCharacterRevisions; }
        export function legacy() { return characters; }
      `,
      [source]: 'import { characters } from "@/server/db"; export const readSource = () => characters;',
      [engine + "index.ts"]: 'export { runProvisioning } from "./simulation/successor-chats/provisioning"; export { apply } from "./world-character-import";',
      [provision]: 'import { runProvisioning } from "@/server/engine"; export const POST = () => runProvisioning();',
      [provisionService]: 'import { readSource } from "../../world-character-source"; export const runProvisioning = () => readSource();',
      [importer]: 'import { readSource } from "./world-character-source"; export const apply = () => readSource();',
      [confirm]: 'import { apply } from "@/server/engine"; export const POST = () => apply();',
    })).toEqual([]);
  });

  it("distinguishes installing deferred image maintenance from calling it during World play", () => {
    const files = {
      "server/images/asset-lifecycle-hooks.ts": 'export function registerIdentityPackMaintenance(_hooks: unknown) {}',
      "server/images/identity-pack-maintenance.ts": `
        import { characters } from "@/server/db";
        import { registerIdentityPackMaintenance } from "./asset-lifecycle-hooks";
        export function imageSweep() { return characters; }
        export function installIdentityPackMaintenance() {
          registerIdentityPackMaintenance({ sweep: imageSweep, invalidateForImages: () => characters });
        }
      `,
      "server/images/index.ts": `
        import { installIdentityPackMaintenance } from "./identity-pack-maintenance";
        installIdentityPackMaintenance();
        export { imageSweep } from "./identity-pack-maintenance";
        export function safeImageRead() { return 1; }
      `,
      [worldPlay]: 'import { safeImageRead } from "@/server/images"; export const play = () => safeImageRead();',
    };
    expect(fixture(files)).toEqual([]);
    expect(fixture({
      ...files,
      [worldPlay]: 'import { imageSweep } from "@/server/images"; export const play = () => imageSweep();',
    })).toEqual(expect.arrayContaining([expect.objectContaining({
      specifier: "characters", file: "apps/web/src/server/images/identity-pack-maintenance.ts",
    })]));
    expect(fixture({
      ...files,
      "server/images/identity-pack-maintenance.ts": files["server/images/identity-pack-maintenance.ts"]
        .replace("sweep: imageSweep", "sweep: imageSweep()"),
    })).toEqual(expect.arrayContaining([expect.objectContaining({ specifier: "characters" })]));
  });

  it("finds an aliased Library table used through a shared helper and a re-export", () => {
    const issues = fixture({
      [worldPlay]: 'import { profile } from "./shared"; export const play = () => profile();',
      [engine + "shared.ts"]: `
        import { cast as profileRows } from "./table-alias";
        const load = () => profileRows;
        export function profile() { return load(); }
      `,
      [engine + "table-alias.ts"]: 'export { characters as cast } from "@/server/db/schema";',
    });
    expect(issues).toEqual(expect.arrayContaining([expect.objectContaining({
      rule: "world-character-access",
      file: "apps/web/src/" + engine + "shared.ts",
      specifier: "characters",
      message: expect.stringContaining("world-characters.ts"),
    })]));
  });

  it("rejects a direct Library schema-family import in gameplay", () => {
    expect(fixture({
      [worldPlay]: 'import { characters } from "@/server/db/schema/library"; export const play = () => characters;',
    })).toEqual(expect.arrayContaining([expect.objectContaining({
      file: "apps/web/src/" + worldPlay, specifier: "characters",
    })]));
  });

  it("requires the HTTP route to use the provisioning service rather than reading the source directly", () => {
    expect(fixture({
      [provision]: 'import { readSource } from "@/server/engine/world-character-source"; export const POST = () => readSource();',
      [source]: 'export const readSource = () => {};',
    })).toEqual(expect.arrayContaining([expect.objectContaining({
      file: "apps/web/src/" + provision, specifier: "readSource",
    })]));
  });

  it.each([
    ['import * as tables from "@/server/db"; export const play = () => tables.characters;', "characters"],
    ['import * as tables from "@/server/db"; const { characters: cast } = tables; export const play = () => cast;', "characters"],
    ['export const play = (db: any) => db.query["characters"].findFirst();', "characters"],
    ['export const play = (db: any) => { const q = db.query; const { characters: table } = q; return table; };', "characters"],
    ['export const play = (sql: any) => sql`SELECT * FROM "public"."characters"`;', "raw Library query"],
    ['export const play = (source: string) => import(source);', "computed import"],
  ])("rejects alternate lookup %s", (code, specifier) => {
    expect(fixture({ [worldPlay]: code })).toEqual(expect.arrayContaining([expect.objectContaining({
      file: "apps/web/src/" + worldPlay,
      specifier,
    })]));
  });

  it.each(["world/route.ts", "sim-command/route.ts", "sim-turn/route.ts", "sim-shared.ts"])(
    "guards the World chat entry %s",
    (entry) => {
      const file = "app/api/chats/[chatId]/" + entry;
      expect(fixture({
        [file]: 'import { characters as library } from "@/server/db"; export const handle = () => library;',
      })).toEqual(expect.arrayContaining([expect.objectContaining({
        file: "apps/web/src/" + file,
        specifier: "characters",
      })]));
    },
  );

  it("allows only the shared legacy dispatcher to read the legacy participants", () => {
    const owned = "app/api/chats/owned.ts";
    const helper = engine + "chat-legacy-participants.ts";
    const files = {
      [owned]: 'import { loadLegacyChatRoster } from "@/server/engine"; export const owned = () => loadLegacyChatRoster();',
      [helper]: 'import { characters } from "@/server/db"; export function loadLegacyChatRoster() { return characters; }',
      [engine + "index.ts"]: 'export { loadLegacyChatRoster } from "./chat-legacy-participants";',
      ["app/api/chats/[chatId]/sim-shared.ts"]: 'import { owned } from "../owned"; export const requireSim = () => owned();',
    };
    expect(fixture(files)).toEqual([]);
    expect(fixture({
      ...files,
      [worldPlay]: 'import { loadLegacyChatRoster } from "./index"; export const play = () => loadLegacyChatRoster();',
    })).toEqual(expect.arrayContaining([expect.objectContaining({
      file: "apps/web/src/" + worldPlay,
      specifier: "loadLegacyChatRoster",
    })]));
  });

  it.each([
    ["world-character-source", source, 'export function read() {}'],
    ["world-character-import", importer, 'export function read() {}'],
    ["simulation/successor-chats/provisioning", provisionService, 'export function read() {}'],
  ])("does not let gameplay call the sanctioned %s module", (specifier, file, contents) => {
    const issues = fixture({
      [worldPlay]: 'import { read } from "./shared"; export const play = () => read();',
      [engine + "shared.ts"]: `export { read } from "./${specifier}";`,
      [file]: contents,
    });
    expect(issues).toEqual(expect.arrayContaining([expect.objectContaining({
      file: "apps/web/src/" + worldPlay,
      specifier: "read",
      message: expect.stringContaining(file),
    })]));
  });
});
