import type { NextRequest } from "next/server";
import { z } from "zod";
import {
  characterProfileSchema,
  emptyCharacterProfile,
  socialReactionCardSchema,
  supportingCastSchema,
  chatPlansSchema,
  CHAT_PREMISE_MAX_CHARS,
} from "@/contracts";
import { isDefaultImageProfileSelection } from "@/contracts/images/image-model-catalog";
import { calendarStartSchema } from "@/lib/clock";
import { parseOr } from "@/lib/parse";
import { jsonError, jsonOk, readBody, withOwnedChat } from "@/server/api";
import {
  editChatScenario,
  isSimRoutedAuthority,
  loadChatScenario,
  readChatEngineAuthority,
  scenarioView,
  seedChatScenario,
} from "@/server/engine";
import { resolveImageProfileForTask } from "@/server/images";
import { chatBusyResponse, loadOwnedChat, type OwnedChat } from "../../owned";

type Params = { chatId: string };

const patchSchema = z.object({
  premise: z.string().trim().max(CHAT_PREMISE_MAX_CHARS).optional(),
  activeSocialCards: z.array(socialReactionCardSchema).optional(),
  sceneAuto: z.enum(["off", "milestones"]).optional(),
  sceneModel: z.string().trim().max(64).optional(),
  supportingCast: supportingCastSchema.optional(),
  plans: chatPlansSchema.optional(),
  calendarStart: calendarStartSchema.optional(),
}).refine((value) => Object.keys(value).length > 0, "at least one scenario field is required");

function primaryProfile(owned: OwnedChat) {
  return parseOr(
    characterProfileSchema,
    owned.character.profile ?? {},
    emptyCharacterProfile(),
    undefined,
    "characters.profile",
  );
}

export const GET = withOwnedChat<Params, OwnedChat>(
  (user, params) => loadOwnedChat(params.chatId, user.id),
  async (_user, owned, _req, ctx) => {
    const { chatId } = await ctx.params;
    const profile = primaryProfile(owned);
    const scenario = (await loadChatScenario(chatId)) ?? seedChatScenario(profile);
    return jsonOk(scenarioView(scenario));
  },
);

export const PATCH = withOwnedChat<Params, OwnedChat>(
  (user, params) => loadOwnedChat(params.chatId, user.id),
  async (_user, owned, req: NextRequest, ctx) => {
    const { chatId } = await ctx.params;
    const busy = chatBusyResponse(chatId);
    if (busy) return busy;
    const body = await readBody(req, patchSchema);
    if (!body.ok) return body.response;
    const sceneModel = body.value.sceneModel;
    if (!isDefaultImageProfileSelection("scene", sceneModel) && !(await resolveImageProfileForTask("scene", sceneModel))) {
      return jsonError("image_profile.pick_unavailable", "The selected scene image model is unavailable. Choose an enabled profile.", 400);
    }
    if (
      body.value.calendarStart !== undefined &&
      isSimRoutedAuthority(await readChatEngineAuthority(chatId))
    ) {
      return jsonError(
        "sim_calendar_managed_by_world",
        "this conversation's calendar is owned by the successor world; change the world calendar rather than the legacy chat scenario anchor",
        409,
      );
    }
    const scenario = await editChatScenario({ chatId, profile: primaryProfile(owned), patch: body.value });
    return jsonOk(scenarioView(scenario));
  },
);
