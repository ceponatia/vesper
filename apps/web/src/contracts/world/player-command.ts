import { z } from "zod";

/**
 * The client mints a stable requestId per tap (`parseOr`-bound as a whitespace-free
 * token; a missing / malformed one degrades to a server-minted id, i.e. no
 * cross-request dedupe for that call). Bounded, but not whitespace-checked here —
 * the route re-validates it before deriving deterministic step ids.
 */
const requestIdBodySchema = z.string().max(512).optional();
// Capped well under `commandIdSchema`'s 256 so the composed per-step command id
// (`sim-command:<chat>:<request>:<step>`) can never overflow it; an over-long or
// whitespace-bearing token fails here and degrades to a server-minted id.
const requestIdSchema = z
  .string()
  .min(1)
  .max(128)
  .refine((value) => !/\s/u.test(value), "requestId cannot contain whitespace");

export const simCommandBodySchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("move"), toZoneId: z.string().min(1).max(256), requestId: requestIdBodySchema }).strict(),
  z.object({ kind: z.literal("end_scene"), requestId: requestIdBodySchema }).strict(),
  z.object({ kind: z.literal("give_item"), itemId: z.string().min(1).max(256), requestId: requestIdBodySchema }).strict(),
  z
    .object({
      kind: z.literal("start_activity"),
      actionDefinitionId: z.string().min(1).max(256),
      targetActorId: z.string().min(1).max(256).optional(),
      requestId: requestIdBodySchema,
    })
    .strict(),
  // The player's time skip — bounded minutes, capped at the storyteller
  // advance's 30 days.
  z
    .object({ kind: z.literal("advance_time"), minutes: z.number().int().min(1).max(30 * 24 * 60), requestId: requestIdBodySchema })
    .strict(),
  // Server-composed skip-style travel — move + a bounded advance to the
  // journey's earliest arrival, atomically.
  z.object({ kind: z.literal("travel"), toZoneId: z.string().min(1).max(256), requestId: requestIdBodySchema }).strict(),
  // command-integrity A4: walk-with-me — invite the co-present primary to travel
  // together. ONE atomic `move_together` command (scene-end + one shared journey +
  // one arrival) can no longer strand the pair mid-move; NPC agency (the
  // deterministic acceptance policy) re-runs inside the locked authority view.
  z.object({ kind: z.literal("move_together"), toZoneId: z.string().min(1).max(256), requestId: requestIdBodySchema }).strict(),
  // Server-composed skip-style activity — start_activity + a bounded drain
  // through its duration, atomically.
  z.object({ kind: z.literal("do_activity"), actionDefinitionId: z.string().min(1).max(256), requestId: requestIdBodySchema }).strict(),
]);

export type SimCommandBody = z.infer<typeof simCommandBodySchema>;
