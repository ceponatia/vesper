import type { NextRequest } from "next/server";
import { z } from "zod";
import {
  characterProfileSchema,
  DiagnosticCollector,
  emptyCharacterProfile,
  garmentOperationListSchema,
} from "@/contracts";
import { parseOr } from "@/lib/parse";
import { jsonError, jsonOk, readBody, withOwnedChat } from "@/server/api";
import { hasOwnedWardrobeItems } from "@/server/engine/chat-wardrobe-items";
import {
  editParticipantWardrobe,
  isSimRoutedAuthority,
  loadChatScenario,
  loadChatState,
  participantWardrobeView,
  readChatEngineAuthority,
  readSimChatGarments,
  readSimChatOutfit,
  resolveSeededOutfit,
  seedChatScenario,
  seedChatState,
} from "@/server/engine";
import { chatBusyResponse, loadOwnedChat, type OwnedChat } from "../../../../owned";

type Params = { chatId: string; characterId: string };

const patchSchema = z.object({
  wornItemIds: z.array(z.string().trim().min(1)).max(40).optional(),
  outfitPresetId: z.string().max(120).optional(),
  outfit: z.never().optional(),
  outfitExposed: z.never().optional(),
  garmentOperations: garmentOperationListSchema.optional(),
}).refine((value) => Object.keys(value).length > 0, "at least one wardrobe field is required");

function targetMember(owned: OwnedChat, characterId: string) {
  return owned.roster.find((member) => member.characterId === characterId) ?? null;
}

function profileFor(member: NonNullable<ReturnType<typeof targetMember>>) {
  return parseOr(characterProfileSchema, member.character.profile ?? {}, emptyCharacterProfile(), undefined, "characters.profile");
}

async function readView(
  chatId: string,
  owned: OwnedChat,
  ownerId: string,
  characterId: string,
  diagnostics = [] as { code: string; message: string }[],
) {
  const member = targetMember(owned, characterId);
  if (!member) return null;
  const profile = profileFor(member);
  const stored = await loadChatState(chatId, characterId);
  const state = await resolveSeededOutfit(stored ?? seedChatState(profile), ownerId, profile);
  const scenario = (await loadChatScenario(chatId)) ?? seedChatScenario(profile);
  const legacy = await participantWardrobeView({ characterId, state, scenario, ownerId, profile, diagnostics });

  // The focused resource must read from the same authority it enforces on write.
  // For the successor primary, character-chat garment state is compatibility
  // storage only; project the simulation world's current worn material instead.
  // If the structured sim read degrades but the name-list read succeeds, keep the
  // authoritative label and deliberately expose no stale legacy readouts.
  if (characterId !== owned.participant.characterId ||
    !isSimRoutedAuthority(await readChatEngineAuthority(chatId))) return legacy;
  const [simOutfit, simGarments] = await Promise.all([
    readSimChatOutfit(chatId),
    readSimChatGarments(chatId),
  ]);


  const simLabel =
    simOutfit ??
    (simGarments?.status === "empty"
      ? "no clothing"
      : simGarments?.status === "fallback"
        ? simGarments.names
        : simGarments?.status === "structured"
          ? simGarments.readouts.map((readout) => readout.name.trim()).filter(Boolean).join(", ")
          : "");
  const simReadouts = simGarments?.status === "structured" ? simGarments.readouts : [];
  return { ...legacy, wardrobeKnown: false, outfitExposed: false, outfitLabel: simLabel, garments: simReadouts };
}

const sameStrings = (a: readonly string[], b: readonly string[]): boolean =>
  a.length === b.length && a.every((value, index) => value === b[index]);

export const GET = withOwnedChat<Params, OwnedChat>(
  (user, params) => loadOwnedChat(params.chatId, user.id),
  async (user, owned, _req, ctx) => {
    const { chatId, characterId } = await ctx.params;
    const view = await readView(chatId, owned, user.id, characterId);
    return view ? jsonOk(view) : jsonError("not_found", "that character is not in this conversation", 404);
  },
);

export const PATCH = withOwnedChat<Params, OwnedChat>(
  (user, params) => loadOwnedChat(params.chatId, user.id),
  async (user, owned, req: NextRequest, ctx) => {
    const { chatId, characterId } = await ctx.params;
    const member = targetMember(owned, characterId);
    if (!member) return jsonError("not_found", "that character is not in this conversation", 404);
    const busy = chatBusyResponse(chatId);
    if (busy) return busy;
    const body = await readBody(req, patchSchema);
    if (!body.ok) return body.response;

    const current = await readView(chatId, owned, user.id, characterId);
    if (!current) return jsonError("not_found", "that character is not in this conversation", 404);
    const changed =
      (body.value.garmentOperations?.length ?? 0) > 0 ||
      (body.value.wornItemIds !== undefined && !sameStrings(body.value.wornItemIds, current.wornItemIds)) ||
      (body.value.outfitPresetId !== undefined && body.value.outfitPresetId !== current.outfitPresetId);
    if (!changed && !(body.value.wornItemIds !== undefined && !current.wardrobeKnown)) return jsonOk(current);

    if (
      characterId === owned.participant.characterId &&
      isSimRoutedAuthority(await readChatEngineAuthority(chatId))
    ) {
      return jsonError(
        "sim_wardrobe_managed_by_world",
        "this character's clothing is owned by the successor world's material state; change it through world actions rather than character-chat wardrobe controls",
        409,
      );
    }

    if (body.value.wornItemIds !== undefined && !(await hasOwnedWardrobeItems(user.id, body.value.wornItemIds))) {
      return jsonError("invalid_wardrobe_item", "choose clothing items from your library", 400);
    }
    const sink = new DiagnosticCollector();
    const { state, scenario } = await editParticipantWardrobe({
      chatId,
      characterId,
      ownerId: user.id,
      profile: profileFor(member),
      patch: body.value,
      sink,
    });
    const diagnostics = sink.items
      .filter((item) => item.code.startsWith("garment_op."))
      .map((item) => ({ code: item.code, message: item.message }));
    return jsonOk(await participantWardrobeView({
      characterId,
      state,
      scenario,
      ownerId: user.id,
      profile: profileFor(member),
      diagnostics,
    }));
  },
);
