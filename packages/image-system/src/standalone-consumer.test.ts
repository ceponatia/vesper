import { execFileSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { it } from "vitest";

it("runs a separate consumer with only the public package installed", () => {
  const packageDir = fileURLToPath(new URL("../", import.meta.url));
  const tmp = mkdtempSync(join(tmpdir(), "image-system-consumer-"));
  try {
    // Use the real workspace artifact and its installed dependencies. The
    // consumer's only application dependency is its own link to the public API.
    cpSync(join(packageDir, "fixtures", "consumer"), tmp, { recursive: true });
    const scope = join(tmp, "node_modules", "@vesper");
    mkdirSync(scope, { recursive: true });
    symlinkSync(packageDir, join(scope, "image-system"), "junction");
    const loader = import.meta.resolve("tsx");
    execFileSync(process.execPath, ["--import", loader, "run.mjs"], { cwd: tmp, timeout: 10_000 });
    execFileSync(process.execPath, ["--import", loader, "layerize.mjs"], { cwd: tmp, timeout: 10_000 });
    execFileSync(process.execPath, ["--conditions=browser", "--import", loader, "browser.mjs"], { cwd: tmp, timeout: 10_000 });
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});
