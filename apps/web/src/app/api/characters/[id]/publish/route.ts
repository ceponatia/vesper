import { z } from "zod";
import { jsonError, jsonOk, readBody, withAuthorizedResource } from "@/server/api";
import { kickAppearanceBlurbs, publishCharacterAppearance } from "@/server/authoring/appearance-blurb";
import { findOwnedCharacter } from "../owned";

const inputSchema = z.object({ expectedAuthoringRevision: z.number().int().positive() }).strict();

export const POST = withAuthorizedResource(
  "character",
  async (user, params: { id: string }) => (await findOwnedCharacter(params.id, user.id)) ?? null,
  async (user, character, req) => {
    const body = await readBody(req, inputSchema, { maxBytes: 1024 });
    if (!body.ok) return body.response;
    const result = await publishCharacterAppearance(user.id, character.id, body.value.expectedAuthoringRevision);
    if (result === "not_found") return jsonError("not_found", "character not found", 404);
    if (result === "conflict") return jsonError("character_conflict", "The saved character changed. Save the latest edits before publishing.", 409);
    kickAppearanceBlurbs();
    return jsonOk({ accepted: true }, 202);
  },
  { limit: "forge" },
);
