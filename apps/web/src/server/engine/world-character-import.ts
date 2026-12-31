import { createHash } from "node:crypto";
import { and, asc, eq } from "drizzle-orm";
import {
  applyWorldCharacterImportSchema, applyWorldCharacterProfileFields, diffWorldCharacterProfile,
  type ApplyWorldCharacterImport, type WorldCharacterImportPreview,
} from "@/contracts/world/character-import";
import { characterChats, db, simBranches, simCharacters, simWorlds, worldCharacterRevisions, worldChatMembers } from "@/server/db";
import { seedChatState } from "./chat-state/seed";
import { upsertChatState } from "./chat-state/store";
import { chatExchangeLockKey, withKeyedLock } from "./keyed-lock";
import { authorizeSimulationCommand } from "./simulation/command-authz";
import type { SimTx } from "./simulation/trigger-projector";
import { readWorldCharacterRevision, recordWorldCharacterImport } from "./simulation/world-character-history";
import { readLibrarySource } from "./world-character-source";
import { worldCharacterFromRevision, worldChatCondition } from "./world-characters";

interface Destination { ownerId: string; chatId: string; actorId?: string | undefined }
const fingerprint = (...values: unknown[]) => createHash("sha256").update(JSON.stringify(values)).digest("hex");

async function resolveDestination(tx: SimTx, input: Destination) {
  const [chat] = await tx.select({
    branchId: characterChats.simBranchId, actorId: worldChatMembers.actorId,
    primaryActorId: characterChats.simPrimaryActorId, sort: worldChatMembers.sort,
  }).from(characterChats).innerJoin(worldChatMembers, eq(worldChatMembers.chatId, characterChats.id))
    .where(and(eq(characterChats.id, input.chatId), eq(characterChats.ownerId, input.ownerId),
      worldChatCondition, input.actorId === undefined ? eq(worldChatMembers.sort, 0) : eq(worldChatMembers.actorId, input.actorId)));
  if (!chat?.branchId) return null;

  // Lock the chat anchors before the branch, matching deletion order. An
  // import changes the profile for every chat attached to this actor on the
  // same branch, and each chat must keep its own starting/earned state.
  const anchors = await tx.select({
    chatId: characterChats.id, primaryActorId: characterChats.simPrimaryActorId, sort: worldChatMembers.sort,
  }).from(characterChats).innerJoin(worldChatMembers, eq(worldChatMembers.chatId, characterChats.id))
    .where(and(eq(characterChats.ownerId, input.ownerId), eq(characterChats.simBranchId, chat.branchId),
      eq(worldChatMembers.actorId, chat.actorId), worldChatCondition))
    .orderBy(asc(characterChats.id))
    .for("share", { of: [characterChats, worldChatMembers] });
  const target = anchors.find((anchor) => anchor.chatId === input.chatId);
  if (!target || target.primaryActorId !== chat.primaryActorId || target.sort !== chat.sort) return null;
  const isPrimary = target.sort === 0;
  if (isPrimary !== (target.primaryActorId === chat.actorId)) return null;
  const [branch] = await tx.select({
    id: simBranches.id, worldId: simBranches.worldId, headSequence: simBranches.headSequence,
    version: simBranches.version, storySecond: simBranches.storySecond, worldTypeId: simWorlds.worldTypeId,
    rulesetVersion: simWorlds.rulesetVersion,
  }).from(simBranches).innerJoin(simWorlds, eq(simWorlds.id, simBranches.worldId))
    .where(and(eq(simBranches.id, chat.branchId), eq(simWorlds.status, "active")))
    .for("update", { of: simBranches });
  if (!branch) return null;
  const [actor] = await tx.select({ id: simCharacters.characterId }).from(simCharacters).where(and(
    eq(simCharacters.branchId, branch.id), eq(simCharacters.characterId, chat.actorId),
  ));
  // Migration 0172 retains secondary chat participants as roster members,
  // with a stable member-* ID but no simulated actor. Never admit a missing
  // primary actor, even if a roster row and profile revision exist for it.
  const rosterOnly = !actor;
  if (rosterOnly && (target.sort <= 0 || !/^member-[0-9a-f]{32}$/.test(chat.actorId))) return null;
  const auth = await authorizeSimulationCommand({ branchId: branch.id, commandId: input.chatId,
    type: "import_world_character", principal: { kind: "player", principalId: input.ownerId } }, tx);
  return auth.allowed ? { branch, actorId: chat.actorId, rosterOnly, anchors } : null;
}

async function comparison(tx: SimTx, input: Destination, branchId: string, actorId: string) {
  const revision = await readWorldCharacterRevision(tx, branchId, actorId);
  if (!revision || revision.ownerId !== input.ownerId) return { status: "unavailable", reason: "copy_missing" } as const;
  const current = worldCharacterFromRevision(revision, branchId);
  if (!current.available) return { status: "unavailable", reason: "copy_missing" } as const;
  if (!revision.sourceId) return { status: "unavailable", reason: "source_missing" } as const;
  const source = await readLibrarySource(tx, input.ownerId, revision.sourceId);
  if (source.status !== "ready") return { status: "unavailable", reason: source.status } as const;
  const incoming = source.character;
  const previewToken = fingerprint(input.ownerId, input.chatId, branchId, actorId, revision.branchId,
    revision.sequence, incoming.id, incoming.revision, incoming.name, incoming.tags, incoming.profile);
  const differences = diffWorldCharacterProfile(current, incoming);
  return { status: "ready", current, incoming, previewToken, differences } as const;
}

export async function previewWorldCharacterImport(input: Destination): Promise<WorldCharacterImportPreview | null> {
  return db().transaction(async (tx) => {
    const dest = await resolveDestination(tx, input);
    if (!dest) return null;
    const result = await comparison(tx, input, dest.branch.id, dest.actorId);
    if (result.status !== "ready") return result;
    return { status: "ready", actorId: dest.actorId, characterName: result.current.name,
      previewToken: result.previewToken, differences: result.differences };
  });
}

type ApplyResult = { status: "applied" | "replayed" | "mismatch" | "not_found" | "stale" | "unavailable" };

export async function applyWorldCharacterImport(input: Destination & ApplyWorldCharacterImport): Promise<ApplyResult> {
  const { chatId, ownerId, ...request } = input;
  if (!applyWorldCharacterImportSchema.safeParse(request).success) return { status: "mismatch" };
  const { actorId, requestId, fields, previewToken } = request;
  return withKeyedLock(chatExchangeLockKey(chatId), () => db().transaction<ApplyResult>(async (tx) => {
    const dest = await resolveDestination(tx, input);
    if (!dest) return { status: "not_found" };
    const branchId = dest.branch.id;
    const requestHash = fingerprint(ownerId, chatId, actorId, previewToken, [...fields].sort());
    const [prior] = await tx.select({ hash: worldCharacterRevisions.requestHash })
      .from(worldCharacterRevisions).where(and(eq(worldCharacterRevisions.branchId, branchId),
        eq(worldCharacterRevisions.requestId, requestId)));
    if (prior) return { status: prior.hash === requestHash ? "replayed" : "mismatch" };

    const result = await comparison(tx, input, branchId, actorId);
    if (result.status !== "ready") return { status: "unavailable" };
    if (previewToken !== result.previewToken) return { status: "stale" };
    const changes = new Set(result.differences.map((diff) => diff.field));
    if (!fields.every((key) => changes.has(key))) return { status: "mismatch" };

    const { current, incoming } = result;
    // Compatibility state can be absent until a chat's first turn. Materialize
    // the old authored seed for all chats sharing this actor and branch, while
    // preserving any state they already hold.
    const seed = seedChatState(current.profile);
    for (const anchor of dest.anchors) {
      await upsertChatState(anchor.chatId, actorId, seed, undefined, tx, { preserveExisting: true });
    }
    const values = applyWorldCharacterProfileFields(current, incoming, fields);
    const sequence = await recordWorldCharacterImport(tx, dest.branch, {
      actorId,
      name: values.name,
      ...(dest.rosterOnly ? { rosterOnly: { previousName: current.name } } : {}),
    });
    await tx.insert(worldCharacterRevisions).values({
      ...values, branchId, actorId, sequence, ownerId, sourceId: incoming.id, requestId, requestHash,
      provenance: "import", avatarImageId: current.avatarImageId, acceptedAvatarImageId: current.acceptedAvatarImageId,
      chatModel: current.chatModel,
    });
    return { status: "applied" };
  }));
}
