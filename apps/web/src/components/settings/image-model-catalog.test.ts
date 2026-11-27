import { imageModelProfileSchema, imageModelSchema, type ImageModel, type ImageModelProfile } from "@vesper/image-system";
import { describe, expect, it } from "vitest";
import { filterModelCatalog, summarizeModelCatalog } from "./image-model-catalog";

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
});
