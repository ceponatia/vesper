import assert from "node:assert/strict";
import { listCapabilities } from "@vesper/image-system";
import { imageAppearancePhraseGroups } from "@vesper/image-system/authoring";
import { IMAGE_LORA_MAX_SCALE } from "@vesper/image-system/catalog";
import { identityPackManualCropRequestSchema } from "@vesper/image-system/identity";
import { imageLabExperimentKinds } from "@vesper/image-system/lab";

assert.deepEqual(listCapabilities([]), []);
assert.ok(imageAppearancePhraseGroups.length > 0);
assert.ok(IMAGE_LORA_MAX_SCALE > 0);
assert.equal(identityPackManualCropRequestSchema.safeParse({}).success, false);
assert.ok(imageLabExperimentKinds.includes("control_probe"));
await assert.rejects(import("@vesper/image-system/server"), { code: "ERR_PACKAGE_PATH_NOT_EXPORTED" });
await assert.rejects(import("@vesper/image-system/server/replicate"), { code: "ERR_PACKAGE_PATH_NOT_EXPORTED" });
await assert.rejects(import("@vesper/image-system/server/layerize"), { code: "ERR_PACKAGE_PATH_NOT_EXPORTED" });
await assert.rejects(import("@vesper/image-system/src/core/models"), { code: "ERR_PACKAGE_PATH_NOT_EXPORTED" });
