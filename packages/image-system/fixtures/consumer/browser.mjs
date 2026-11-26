import assert from "node:assert/strict";
import { listCapabilities } from "@vesper/image-system";

assert.deepEqual(listCapabilities([]), []);
await assert.rejects(import("@vesper/image-system/server"), { code: "ERR_PACKAGE_PATH_NOT_EXPORTED" });
