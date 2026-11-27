import { imageModelProfileSchema, imageModelSchema, type ImageModel, type ImageModelProfile } from "@vesper/image-system";
import { describe, expect, it } from "vitest";
import { CIVITAI_QWEN_IMAGE_21_SLUG } from "@vesper/image-system/catalog";
import { imageCatalogModelSchema } from "@/contracts/images/image-model-catalog";
import { filterModelCatalog, sortModelCatalog, summarizeModelCatalog } from "./image-model-catalog";

/**
 * The defect this file kills: a disabled profile was counted as an available
 * task/default in the catalog. That let an administrator filter to a task the
 * model cannot currently serve, and made the compact row overstate its active
 * configuration.
 */

function model(overrides: Record<string, unknown> = {}): ImageModel {
  return imageModelSchema.parse({
    id: "model-qwen",
    slug: "qwen/qwen-image-2.1:deadbeef",
    label: "Qwen 2.1 LoRA",
    canGenerate: true,
    canEdit: true,
    ...overrides,
  });
}

function profile(overrides: Record<string, unknown> = {}): ImageModelProfile {
  return imageModelProfileSchema.parse({
    id: "profile-portrait",
    imageModelId: "model-qwen",
    key: "portrait-default",
    label: "Portrait default",
    task: "portrait",
    operation: "generate",
    promptStrategy: "text_to_image_description",
    ...overrides,
  });
}

describe("the image model catalog", () => {
  it("summarizes only enabled profiles, including a truthful none/default state", () => {
    const row = model();
    const enabledDefault = profile({ id: "enabled-default", isDefault: true });
    const disabledDefault = profile({
      id: "disabled-default",
      task: "scene",
      enabled: false,
      isDefault: true,
    });

    expect(summarizeModelCatalog(row, [enabledDefault, disabledDefault])).toMatchObject({
      provider: "Replicate",
      enabledProfiles: [enabledDefault],
      defaultTasks: ["portrait"],
      capability: "Generates and edits",
    });
    expect(summarizeModelCatalog(model({ canGenerate: false, canEdit: false }), [])).toMatchObject({
      enabledProfiles: [],
      defaultTasks: [],
      capability: "No detected image capability",
    });
  });

  it("filters enabled task profiles and searches label, slug, and provider without case sensitivity", () => {
    const row = model();
    const disabledScene = profile({ task: "scene", enabled: false });
    const profiles = new Map([[row.id, [profile(), disabledScene]]]);

    expect(filterModelCatalog([row], profiles, "QWEN 2.1", "all")).toEqual([row]);
    expect(filterModelCatalog([row], profiles, "DEADBEEF", "all")).toEqual([row]);
    expect(filterModelCatalog([row], profiles, "REPLICATE", "all")).toEqual([row]);
    expect(filterModelCatalog([row], profiles, "", "portrait")).toEqual([row]);
    expect(filterModelCatalog([row], profiles, "", "scene")).toEqual([]);
  });

  it("puts enabled rows first and sorts visible names, or provider then name, without mutating the registry", () => {
    const make = (id: string, description: string, slug: string, enabled = true) =>
      imageCatalogModelSchema.parse({ ...model({ id, slug }), description, enabled });
    const rows = [
      make("off-wiro", "Apple", "wiro/bytedance/seedream-5-5", false),
      make("civitai", "Zulu", CIVITAI_QWEN_IMAGE_21_SLUG),
      make("beta-b", "beta", "test/b"),
      make("wiro", "alfa", "wiro/qwen/qwen-image-2-1"),
      make("beta-a", "Beta", "test/a"),
      make("off-replicate", "Cedar", "test/disabled", false),
      make("replicate-top", "Amber", "test/top"),
    ];

    expect(sortModelCatalog(rows, "alphabetical").map((row) => row.id)).toEqual([
      "wiro", "replicate-top", "beta-a", "beta-b", "civitai", "off-wiro", "off-replicate",
    ]);
    expect(sortModelCatalog(rows, "provider").map((row) => row.id)).toEqual([
      "civitai", "replicate-top", "beta-a", "beta-b", "wiro", "off-replicate", "off-wiro",
    ]);
    expect(rows.map((row) => row.id)).toEqual([
      "off-wiro", "civitai", "beta-b", "wiro", "beta-a", "off-replicate", "replicate-top",
    ]);
  });
});
