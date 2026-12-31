import {
  worldCharacterImportPreviewSchema,
  worldCharacterImportResultSchema,
  worldCharacterImportValuesSchema,
  type ApplyWorldCharacterImport,
} from "@/contracts/world/character-import";
import { apiGet, apiPost, withQuery } from "./http";

function resourcePath(chatId: string, resource: "character-import" | "character-profile"): string {
  return `/api/successor-chats/${encodeURIComponent(chatId)}/${resource}`;
}

export const worldCharactersApi = {
  profile: (chatId: string, actorId: string) =>
    apiGet(worldCharacterImportValuesSchema, withQuery(resourcePath(chatId, "character-profile"), { actorId })),
  previewImport: (chatId: string, actorId: string) =>
    apiGet(worldCharacterImportPreviewSchema, withQuery(resourcePath(chatId, "character-import"), { actorId })),
  applyImport: (chatId: string, body: ApplyWorldCharacterImport) =>
    apiPost(worldCharacterImportResultSchema, resourcePath(chatId, "character-import"), body),
};
