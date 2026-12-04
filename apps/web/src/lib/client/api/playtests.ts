import { z } from "zod";
import { playtestFixtureSummarySchema } from "@/contracts/turns/chat-playtest";
import { apiGet } from "./http";

export const playtestsApi = {
  list: () => apiGet(z.object({ fixtures: z.array(playtestFixtureSummarySchema) }), "/api/chats/scenarios"),
};
