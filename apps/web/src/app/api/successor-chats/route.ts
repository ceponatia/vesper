import { z } from "zod";
import { provisioningRequestIdSchema } from "@vesper/simulation-core/provisioning";
import { jsonError, jsonOk, readBody, withUser } from "@/server/api";
import { tryKeyedLock } from "@/server/engine";
import { runProvisioning } from "@/server/engine/simulation/successor-chats/provisioning";
import { listSuccessorChats } from "@/server/engine/simulation/successor-chats/listing";

/** The Worlds page's authenticated successor-chat entry point. */

const createBodySchema = z
  .object({
    characterId: z.string().min(1).max(120),
    title: z.string().trim().max(120).optional(),
    /**
     * REQUIRED (unlike the sim-command lane's optional token): provisioning
     * cannot promise "one world per tap" without a stable key, and there is no
     * degraded default that still keeps that promise. A malformed one is a
     * plain 400 through `readBody`'s boundary parse.
     */
    requestId: provisioningRequestIdSchema,
  })
  .strict();

export const POST = withUser(async (user, req) => {
  const body = await readBody(req, createBodySchema);
  if (!body.ok) return body.response;

  // Serialize per OWNER. This handler is then the single writer for this
  // account's worlds — which is also what makes the quota count race-free.
  // Contention turns away with the message lane's quiet busy face (the
  // `chat_busy` idiom, ruling A1-1) rather than queueing a second world.
  const held = tryKeyedLock(`successor_provision:${user.id}`, async () => {
    const result = await runProvisioning({
      ownerId: user.id,
      ownerName: user.name ?? "",
      requestId: body.value.requestId,
      characterId: body.value.characterId,
      title: body.value.title?.trim() ?? "",
    });
    return jsonOk(result.body, result.status);
  });
  if (held === null) {
    return jsonError("provision_busy", "another world is already being created for you; try again in a moment", 409);
  }
  return held;
});

/** GET /api/successor-chats — the caller's successor chats, newest first, with each world's clock. */
export const GET = withUser(async (user) => {
  return jsonOk(await listSuccessorChats(user.id));
});
