import { z } from "zod";

export const playtestActionSchema = z.object({
  id: z.string(),
  label: z.string(),
  minutes: z.number().int().positive(),
});

export const playtestFixtureSummarySchema = z.object({
  id: z.string(),
  title: z.string(),
  brief: z.string(),
});

export const playtestOutcomeSchema = z.object({
  actionId: z.string(),
  summary: z.string(),
  clockMinutes: z.number().int().nonnegative(),
}).strict();

export const playtestRunSchema = z.object({
  chatId: z.string(),
  fixture: playtestFixtureSummarySchema,
  characterName: z.string(),
  situation: z.string(),
  clockMinutes: z.number().int().nonnegative(),
  actions: z.array(playtestActionSchema),
  outcome: playtestOutcomeSchema.nullable(),
});

export type PlaytestRun = z.infer<typeof playtestRunSchema>;
export type PlaytestOutcome = z.infer<typeof playtestOutcomeSchema>;
