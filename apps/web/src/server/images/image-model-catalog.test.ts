import { describe, expect, it } from "vitest";
import { imageModelProfileSchema, type ImageProfileTask } from "@vesper/image-system";
import { referenceCapacity } from "@vesper/image-system/catalog";
import { wiroCatalog, wiroProfileSpecs, wiroProfileTasks } from "@/contracts/images/image-model-catalog";
import { REFERENCE_MODEL_SLUG } from "@/contracts/images/image-workflow-defaults";
import { wiroModelFromDetail, type WiroCatalogEntry } from "../ai/wiro-models";
import { describeCatalogModel, profileWorkflowProblem, wiroProfileConfigurationProblem } from "./image-model-catalog";

const customEndpoint = { slug: "wiro/example/registered-image", description: "Registered Image", registered: true } as const;

function signedSchema(entry: WiroCatalogEntry) {
  const [, slugowner, slugproject] = entry.slug.split("/");
  const binding = "binding" in entry ? entry.binding : null;
  const endpoint = wiroModelFromDetail(entry, {
    result: true, errors: [], tool: [{
      slugowner, slugproject, categories: ["image-generation", "image-editing"],
      parameters: [{ items: [
        { id: "prompt", type: "textarea", required: true },
        { id: "inputImage", type: "combinefileinput", maxFiles: binding === "standard" ? 1 : 10 },
        ...(binding === "advanced"
          ? ["width", "height"].map((id) => ({ id, type: "integer", min: 240, max: 4096, defaultvalue: 1024 }))
          : binding === "standard"
            ? [{ id: "resolution", type: "select", options: ["1K", "2K"], defaultvalue: "1K" }]
            : []),
      ] }],
    }],
  });
  if (!endpoint) throw new Error(`Synthetic Tool Detail did not load: ${entry.slug}`);
  return {
    ...endpoint, description: entry.description, enabled: true, unavailable: null,
    forPortrait: true, forVariant: true, forScene: true, forImageGenerator: true, forImageLab: !("registered" in entry),
  };
}

function candidate(imageModelId: string, task: ImageProfileTask) {
  const shape = wiroProfileTasks.find((entry) => entry === task);
  return imageModelProfileSchema.parse({
    id: `fixture-${task}`, imageModelId, label: `Fixture ${task}`, task,
    ...(shape ? wiroProfileSpecs[shape] : { key: `fixture-${task}`, operation: "generate", promptStrategy: "text_to_image_description" }),
  });
}

const workflowKey = (task: ImageProfileTask) => task === "chat_look" ? "chatLook" : task === "chat_place" ? "chatPlace" : task;

describe("exact Wiro endpoint to workflow coverage matrix", () => {
  it.each([...wiroCatalog, customEndpoint])("uses signed inputs and reviewed app lanes for $slug", (entry) => {
    const model = signedSchema(entry);
    const profiles = wiroProfileTasks.map((task) => candidate(model.id, task));
    const ready = describeCatalogModel(model, profiles);
    const empty = describeCatalogModel(model, []);

    expect(ready.workflows.generator).toBeNull();
    expect(ready.workflows.labComparison).toBe("registered" in entry ? "Disabled for Image Lab" : null);
    expect(ready.workflows.pinnedLab).toBe("Requires an immutable provider revision");
    expect(ready.workflows.labFinishing).toBe("Requires an immutable provider revision");
    expect(ready.workflows.identityTrial).toBe("Requires an immutable provider revision");
    expect(ready.workflows.labPortraitBaseline).toBe("Baseline needs original-task recovery for its saved production selection");
    expect(ready.workflows.labSceneBaseline).toBe(ready.workflows.labPortraitBaseline);
    expect(ready.workflows.chatLook).toBe(profileWorkflowProblem(model, candidate(model.id, "chat_look")));
    expect(ready.workflows.chatPlace).toBe(profileWorkflowProblem(model, candidate(model.id, "chat_place")));
    expect(ready.workflows.faceRepair).toBe("Requires a reviewed face-repair method and two reference images");

    if ("binding" in entry) {
      expect(referenceCapacity(model).max).toBe(entry.binding === "standard" ? 1 : 10);
      expect(empty.availableWiroProfileTasks).toEqual(wiroProfileTasks);
      for (const profile of profiles) {
        const workflow = workflowKey(profile.task);
        expect(empty.workflows[workflow]).toBe("Requires a compatible enabled task profile");
        expect(wiroProfileConfigurationProblem(model, profile)).toBeNull();
        expect(profileWorkflowProblem(model, profile)).toBeNull();
        expect(ready.workflows[workflow]).toBeNull();
      }
      expect(ready.workflows.referenceViews).toBeNull();
      expect(ready.workflows.bareReferenceViews).toBe(model.slug === REFERENCE_MODEL_SLUG
        ? null : "Not approved for unclothed reference views on this endpoint");
    } else {
      expect(ready.availableWiroProfileTasks).toEqual([]);
      for (const profile of profiles) {
        const workflow = workflowKey(profile.task);
        expect(ready.workflows[workflow]).toBe("Requires a reviewed Wiro endpoint");
        expect(profileWorkflowProblem(model, profile)).toBe(ready.workflows[workflow]);
      }
    }
    for (const task of ["text_repair", "example_transform", "image_set"] as const) {
      expect(wiroProfileConfigurationProblem(model, candidate(model.id, task))).toBe("No authored Vesper workflow uses this task");
    }
  });

  it("shows the same chat contract refusal in Settings and in execution", () => {
    const entry = wiroCatalog.find(({ slug }) => slug === REFERENCE_MODEL_SLUG);
    if (!entry) throw new Error("The reviewed reference-view endpoint is missing");
    const model = signedSchema(entry);
    for (const [task, role, reason] of [
      ["chat_look", "location", "Chat Look must be able to send the accepted portrait as an identity reference"],
      ["chat_place", "identity", "Chat Place is a text-only establishing shot; it cannot require reference images"],
    ] as const) {
      const workflow = candidate(model.id, task);
      const profile = { ...workflow, referencePolicy: { ...workflow.referencePolicy, requiredRoles: [role] } };
      expect(wiroProfileConfigurationProblem(model, profile)).toBe(reason);
      expect(profileWorkflowProblem(model, profile)).toBe(reason);
      expect(describeCatalogModel(model, [profile]).workflows[workflowKey(task)]).toBe(reason);
    }
  });

  it("shares disabled, unavailable, bad schema and unsupported override reasons", () => {
    const entry = wiroCatalog.find(({ slug }) => slug === REFERENCE_MODEL_SLUG);
    if (!entry) throw new Error("The reviewed reference-view endpoint is missing");
    const model = signedSchema(entry);
    const item = candidate(model.id, "item");
    for (const [endpoint, problem] of [
      [{ ...model, enabled: false }, "Disabled in Image Models"],
      [{ ...model, unavailable: "Provider schema unavailable" }, "Provider schema unavailable"],
      [{ ...model, canGenerate: false }, "Missing the operation or required references for this workflow"],
    ] as const) {
      expect(wiroProfileConfigurationProblem(endpoint, item)).toBe(problem);
      expect(profileWorkflowProblem(endpoint, item)).toBe(problem);
      const row = describeCatalogModel(endpoint, [item]);
      expect(row.workflows.item).toBe(problem);
      expect(row.availableWiroProfileTasks).not.toContain("item");
    }
    const stale = { ...item, providerOverrides: { absentField: 10 } };
    expect(wiroProfileConfigurationProblem(model, stale)).toContain("absentField");
    expect(describeCatalogModel(model, [stale]).workflows.item).toBe(profileWorkflowProblem(model, stale));
    expect(describeCatalogModel(model, [{ ...item, enabled: false }]).workflows.item).toBe("Profile disabled");
  });
});
