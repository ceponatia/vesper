import type { ImageModel } from "@vesper/image-system";
import { referenceCapacity } from "@vesper/image-system/catalog";
import type { ImageLabControlKind, ImageLabExperimentKind } from "@vesper/image-system/lab";

interface PinnedLabOperation {
  kind: ImageLabExperimentKind;
  controlKind: ImageLabControlKind | null;
  loraOnly?: boolean;
}

export function pinnedLabOperationProblem(model: ImageModel, operation: PinnedLabOperation): string | null {
  const { kind, controlKind, loraOnly } = operation;
  const usesFixture = kind === "controlled_portrait" || kind === "controlled_scene" || kind === "two_character_scene";
  const controls = model.advancedCapabilities.additionalImageInputs;
  const fixtureBindings = usesFixture
    ? controls.filter(({ roleHint }) => controlKind ? roleHint === controlKind :
      roleHint === "pose" || roleHint === "depth" || roleHint === "edge")
    : [];
  const required = controls.filter(({ binding }) => binding.required && binding.field !== model.referenceField);
  if (required.length > 1 || required.some((control) => !fixtureBindings.includes(control))) {
    return "Requires a dedicated image control this experiment cannot supply";
  }

  const requiredReferences = kind === "two_character_scene" || (kind === "finishing_pass" && !loraOnly) ? 2 :
    (kind === "controlled_portrait" || kind === "controlled_scene") && fixtureBindings.length === 0 ? 2 : 1;
  if (referenceCapacity(model).max < requiredReferences) {
    return `Requires at least ${String(requiredReferences)} primary references`;
  }
  return null;
}
