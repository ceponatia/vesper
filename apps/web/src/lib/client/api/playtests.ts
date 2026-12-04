import { z } from "zod";
import { playtestFixtureSummarySchema, playtestRunSchema } from "@/contracts/turns/chat-playtest";
import { apiGet, apiPost } from "./http";

const runPath = (chatId: string) => `/api/chats/${encodeURIComponent(chatId)}/authored-scenario`;

export const playtestsApi = {
  list: () => apiGet(z.object({ fixtures: z.array(playtestFixtureSummarySchema) }), "/api/chats/scenarios"),
  get: (chatId: string) => apiGet(playtestRunSchema, runPath(chatId)),
  choose: (chatId: string, actionId: string) => apiPost(playtestRunSchema, runPath(chatId), { actionId }),
};
