import { z } from "zod";
import { playtestFixtureSummarySchema, playtestRunSchema } from "@/contracts/turns/chat-playtest";
import { apiGet, apiPost } from "./http";

const base = "/api/admin/self/playtests";
const runPath = (chatId: string) => `${base}/${encodeURIComponent(chatId)}`;

export const playtestsApi = {
  list: () => apiGet(z.object({ fixtures: z.array(playtestFixtureSummarySchema) }), base),
  start: (fixtureId: string) => apiPost(playtestRunSchema, base, { fixtureId }),
  get: (chatId: string) => apiGet(playtestRunSchema, runPath(chatId)),
  choose: (chatId: string, actionId: string) => apiPost(playtestRunSchema, runPath(chatId), { actionId }),
};
