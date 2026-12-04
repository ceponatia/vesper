import { z } from "zod";

export const playtestFixtureSummarySchema = z.object({
  id: z.string(),
  title: z.string(),
  brief: z.string(),
});
