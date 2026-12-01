import type { ScenePoseSelection } from "@/contracts/images/scene-pose";
import type { ResolvedImageProfile } from "@vesper/image-system";
import { hasImageProviderForModel } from "@/server/ai";
import { resolveImageProfileForTask } from "./model-profiles";
import { loadConsumableReferenceView, type ReferenceViewUnavailableReason } from "./reference-view-consume";
import { sceneProfileSupportsPose } from "./scene";
import { loadScenePoseUpload } from "./scene-pose-upload";

export type ResolvedScenePose = ScenePoseSelection & {
  characterId: string;
  frontImageId: string;
  sceneProfileId: string;
};

export function scenePoseProfileRejection(profile: ResolvedImageProfile | null): string | null {
  if (!profile || !hasImageProviderForModel(profile.model) || !sceneProfileSupportsPose(profile)) {
    return "Choose a scene model that accepts both a pose image and a character reference.";
  }
  return null;
}

export function scenePoseFrontViewRejection(reason: ReferenceViewUnavailableReason): string {
  if (reason === "ineligible") return "This front view isn't eligible for the character.";
  return "Approve a current front view in Portrait Studio before using it with this pose.";
}

export async function resolveScenePose(input: {
  ownerId: string;
  subject: { id: string };
  selection: ScenePoseSelection;
  sceneModel: string | null | undefined;
}): Promise<{ ok: true; pose: ResolvedScenePose } | { ok: false; reason: string }> {
  const profile = await resolveImageProfileForTask("scene", input.sceneModel);
  const rejection = scenePoseProfileRejection(profile);
  if (rejection || !profile) return { ok: false, reason: rejection ?? "No scene model is available." };
  const pose = await loadScenePoseUpload(input.ownerId, input.selection.imageId);
  if (!pose) return { ok: false, reason: "This pose image is no longer available. Choose another pose." };
  const front = await loadConsumableReferenceView({
    ownerId: input.ownerId,
    characterId: input.subject.id,
    view: { angle: "front_full", wardrobe: input.selection.wardrobe },
  });
  if (!front.ok) return { ok: false, reason: scenePoseFrontViewRejection(front.reason) };
  return {
    ok: true,
    pose: { ...input.selection, characterId: input.subject.id, frontImageId: front.imageId, sceneProfileId: profile.profile.id },
  };
}
