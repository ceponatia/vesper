import { jsonError, jsonOk, withAuthorizedResource } from "@/server/api";
import { readWorldCharacterProfile } from "@/server/engine";

type Params = { chatId: string };

export const GET = withAuthorizedResource(
  "world character",
  async (user, { chatId }: Params, req) => {
    const actorId = req.nextUrl.searchParams.get("actorId");
    if (!actorId || actorId.length > 256) return null;
    return readWorldCharacterProfile({ chatId, ownerId: user.id, actorId });
  },
  async (_user, character) => {
    if (!character.available) return jsonError("world_profile_unavailable", "This world’s character profile could not be recovered.", 409);
    return jsonOk({ name: character.name, tags: character.tags, profile: character.profile });
  },
);
