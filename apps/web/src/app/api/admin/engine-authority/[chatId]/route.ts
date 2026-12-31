import { and, eq } from "drizzle-orm";
import { z } from "zod";
import { engineAuthoritySchema } from "@vesper/simulation-core/contracts/authority";
import { jsonError, jsonOk, readBody, withOwnerAdminOwnedChat } from "@/server/api";
import { readChatEngineAuthority, setAdminChatEngineAuthority } from "@/server/engine";
import { characterChats, db } from "@/server/db";

type Params = { chatId: string };
type OwnedChat = NonNullable<Awaited<ReturnType<typeof ownedChat>>>;

const patchBodySchema = z
  .object({
    authority: engineAuthoritySchema.optional(),
    ragEligibility: z.boolean().optional(),
    /** Explicit null unlinks the successor branch; omit to leave untouched. */
    simBranchId: z.string().min(1).max(256).nullable().optional(),
    simPlayerActorId: z.string().min(1).max(256).nullable().optional(),
    simPrimaryActorId: z.string().min(1).max(256).nullable().optional(),
  })
  .strict()
  .refine(
    (body) =>
      body.authority !== undefined ||
      body.ragEligibility !== undefined ||
      body.simBranchId !== undefined ||
      body.simPlayerActorId !== undefined ||
      body.simPrimaryActorId !== undefined,
    { message: "Nothing to change" },
  );

// An owner must be able to repair an incomplete old mapping even when a
// gameplay roster cannot resolve. Never consult the Library for that check.
async function ownedChat(user: { id: string }, params: Params) {
  const [row] = await db().select({ id: characterChats.id })
    .from(characterChats)
    .where(and(eq(characterChats.id, params.chatId), eq(characterChats.ownerId, user.id)));
  return row ?? null;
}

/** Read the engine-authority dial for an owner-admin's own chat only. */
export const GET = withOwnerAdminOwnedChat<Params, OwnedChat>(ownedChat, async (_user, owned) => {
  const state = await readChatEngineAuthority(owned.id);
  if (!state) return jsonError("not_found", "chat not found", 404);
  return jsonOk(state);
});

/** Change the engine-authority dial for an owner-admin's own chat only. */
export const PATCH = withOwnerAdminOwnedChat<Params, OwnedChat>(ownedChat, async (user, owned, req) => {
  const body = await readBody(req, patchBodySchema);
  if (!body.ok) return body.response;

  const result = await setAdminChatEngineAuthority({
    chatId: owned.id,
    byUserId: user.id,
    ...(body.value.authority === undefined ? {} : { authority: body.value.authority }),
    ...(body.value.ragEligibility === undefined ? {} : { ragEligibility: body.value.ragEligibility }),
    ...(body.value.simBranchId === undefined ? {} : { simBranchId: body.value.simBranchId }),
    ...(body.value.simPlayerActorId === undefined ? {} : { simPlayerActorId: body.value.simPlayerActorId }),
    ...(body.value.simPrimaryActorId === undefined
      ? {}
      : { simPrimaryActorId: body.value.simPrimaryActorId }),
  });
  if (!result) return jsonError("not_found", "chat not found", 404);
  if (result === "incomplete_world_link") {
    return jsonError(result, "Select a world branch with a player and a companion before switching.", 409);
  }
  if (result === "world_identity_conflict") {
    return jsonError(result, "A linked world must retain its character roster.", 409);
  }
  return jsonOk(result);
});
