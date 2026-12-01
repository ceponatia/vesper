import { SCENE_POSE_UPLOAD_SOURCE } from "@/contracts/images/image-generator-upload";
import type { ScenePoseOption } from "@/contracts/images/scene-pose";
import { imageMeta, readImageBytes } from "./asset-storage";
import { listImageGeneratorUploads } from "./image-generator-store";
import { ownedImageRow } from "./owned-image-reads";

/** Only ready, explicitly tagged uploads may serve as a pose. */
export async function loadScenePoseUpload(ownerId: string, imageId: string): Promise<Buffer | null> {
  const row = await ownedImageRow(imageId, ownerId);
  if (!row || row.kind !== "generator_output" || row.status !== "ready" ||
      imageMeta(row.meta)["source"] !== SCENE_POSE_UPLOAD_SOURCE) return null;
  return readImageBytes(row);
}

/** A separate filter over the same assets shown in the Generator's Uploads list. */
export async function listScenePoseUploads(ownerId: string): Promise<ScenePoseOption[]> {
  const uploads = await listImageGeneratorUploads(ownerId, SCENE_POSE_UPLOAD_SOURCE);
  return uploads.filter((upload): upload is ScenePoseOption => upload.source === SCENE_POSE_UPLOAD_SOURCE);
}
