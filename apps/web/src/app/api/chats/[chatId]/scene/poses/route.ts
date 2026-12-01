import { imageGeneratorUploadRequestSchema } from "@/contracts/images/image-generator-upload";
import type { ScenePoseChoices } from "@/contracts/images/scene-pose";
import { jsonError, jsonOk, readBody, uploadRejection, withOwnedChat } from "@/server/api";
import { isSimRoutedAuthority, loadChatScenario, readChatEngineAuthority } from "@/server/engine";
import { getReferenceViewSet, resolveImageProfileForTask } from "@/server/images";
import { scenePoseFrontViewRejection, scenePoseProfileRejection } from "@/server/images/scene-pose-eligibility";
import { listScenePoseUploads } from "@/server/images/scene-pose-upload";
import { uploadScenePoseReference } from "@/server/images/upload";
import { loadOwnedChat, type OwnedChat } from "../../../owned";
import { readScenePoseSubject } from "../queue";

type Params = { chatId: string };

const POSE_WORLD_UNAVAILABLE = "Pose references aren’t available for this chat.";
const POSE_GROUP_UNAVAILABLE = "Choose a scene with one character to use a pose reference.";

export const GET = withOwnedChat<Params, OwnedChat>(
  (user, params) => loadOwnedChat(params.chatId, user.id),
  async (user, owned) => {
    const chatId = owned.chat.id;
    const uploads = await listScenePoseUploads(user.id);
    if (isSimRoutedAuthority(await readChatEngineAuthority(chatId))) {
      return jsonOk({ uploads, profileProblem: POSE_WORLD_UNAVAILABLE,
        fronts: { clothed: POSE_WORLD_UNAVAILABLE, bare: POSE_WORLD_UNAVAILABLE } } satisfies ScenePoseChoices);
    }
    const [subject, scenario] = await Promise.all([
      readScenePoseSubject(chatId, owned.character, owned.roster.map(({ character }) => character)),
      loadChatScenario(chatId),
    ]);
    if (!subject) {
      return jsonOk({ uploads, profileProblem: POSE_GROUP_UNAVAILABLE,
        fronts: { clothed: POSE_GROUP_UNAVAILABLE, bare: POSE_GROUP_UNAVAILABLE } } satisfies ScenePoseChoices);
    }

    const [profile, viewSet] = await Promise.all([
      resolveImageProfileForTask("scene", scenario?.sceneModel),
      getReferenceViewSet(subject.id, user.id),
    ]);
    function frontProblem(wardrobe: "clothed" | "bare"): string | null {
      const front = viewSet.views.find((view) => view.angle === "front_full" && view.wardrobe === wardrobe);
      if (front?.consumable === true) return null;
      const state = front?.state;
      return scenePoseFrontViewRejection(
        state === undefined || state === "missing" ? "none_built" : state === "approved" ? "stale" : state,
      );
    }
    return jsonOk({
      uploads,
      profileProblem: scenePoseProfileRejection(profile),
      fronts: { clothed: frontProblem("clothed"), bare: frontProblem("bare") },
    } satisfies ScenePoseChoices);
  },
);

/** Store a privately reusable raster; this route never queues a scene. */
export const POST = withOwnedChat<Params, OwnedChat>(
  (user, params) => loadOwnedChat(params.chatId, user.id),
  async (user, owned, req) => {
    if (owned.chat.archivedAt) return jsonError("chat_archived", "Restore this conversation before uploading a pose.", 409);
    if (isSimRoutedAuthority(await readChatEngineAuthority(owned.chat.id))) {
      return jsonError("scene_visual_authority_unavailable", POSE_WORLD_UNAVAILABLE, 409);
    }
    const parsed = await readBody(req, imageGeneratorUploadRequestSchema);
    if (!parsed.ok) return parsed.response;

    const blocked = await uploadRejection(user, req, parsed.value.dataUrl);
    if (blocked) return blocked;
    const result = await uploadScenePoseReference({
      userId: user.id,
      dataUrl: parsed.value.dataUrl,
      ...(parsed.value.fileName ? { fileName: parsed.value.fileName } : {}),
    });
    if (!result.ok) return jsonError("bad_request", result.error, 400);
    return jsonOk({ imageId: result.imageId }, 201);
  },
  { limit: "upload" },
);
