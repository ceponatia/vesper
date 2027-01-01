import { z } from "zod";
import { arrayOf } from "../shared";

/**
 * The player-facing world envelope for a routed chat:
 * where the player is (`place`) or is walking to (`transit`), the cast's
 * whereabouts, the open walkable `destinations`, `held` items, and whether a
 * scene is standing. Every field is forgiving — a degraded field falls back, the
 * card renders what it has.
 */
export const chatWorldSchema = z.object({
  place: z
    .object({
      label: z.string().catch(""),
      privacy: z.string().catch("public"),
    })
    .nullable()
    .catch(null),
  transit: z
    .object({
      toLabel: z.string().catch(""),
      arrivesInSeconds: z.number().catch(0),
    })
    .nullable()
    .catch(null),
  cast: arrayOf(
    z.object({
      actorId: z.string().catch(""),
      name: z.string().catch(""),
      whereabouts: z.string().catch(""),
      present: z.boolean().catch(false),
      /** The give-item target (slice 3): true for the chat's primary. */
      isPrimary: z.boolean().catch(false),
    }),
  ),
  destinations: arrayOf(
    z.object({
      zoneId: z.string(),
      label: z.string().catch(""),
      mode: z.string().catch("walk"),
      travelSeconds: z.number().catch(0),
    }),
  ),
  held: arrayOf(z.object({ itemId: z.string(), name: z.string().catch("") })),
  /** Player-startable actions (slice 3) — the card renders the `available` ones as chips. */
  actions: arrayOf(
    z.object({
      id: z.string(),
      label: z.string().catch(""),
      durationSeconds: z.number().catch(0),
      available: z.boolean().catch(false),
      unavailableReason: z.string().optional().catch(undefined),
    }),
  ),
  sceneOpen: z.boolean().catch(false),
  /**
   * Drain-hardening A5 slice 5: present while a durable time job is catching this branch's world
   * up after a long skip — the card renders staged progress and keeps polling until it clears
   * (the server owns completion). Absent = no catch-up in flight.
   */
  catchingUp: z
    .object({
      targetStorySecond: z.number().catch(0),
      reachedStorySecond: z.number().catch(0),
    })
    .nullish()
    .catch(null)
    .transform((v) => v ?? null),
});
export type ChatWorld = z.infer<typeof chatWorldSchema>;

/**
 * The `travel` command's outcome (ruling 20): a landing (`traveled`, with the
 * arrival `toStorySecond`) OR the public refusal face (`rejected`, with
 * `publicReason` + `legalAlternatives`). Both arrive at 200 so the card reads
 * the refusal instead of a flattened HTTP-error body.
 */
export const simTravelResultSchema = z.object({
  status: z.enum(["traveled", "rejected"]).catch("rejected"),
  toStorySecond: z.number().nullable().catch(null),
  arrived: z.boolean().catch(false),
  /** True when the move committed but durable world catch-up must finish it. */
  drainShort: z.boolean().catch(false),
  code: z.string().catch(""),
  publicReason: z.string().catch(""),
  legalAlternatives: z.array(z.string()).catch([]),
});
export type SimTravelResult = z.infer<typeof simTravelResultSchema>;

/**
 * The `move_together` (walk-with-me) outcome (command-integrity A4): both walked
 * together (`accompanied` — true by construction; the atomic command has no
 * partial-commit "player alone" divergence) OR the public refusal face
 * (`rejected` — the primary declined the invite, or a move was refused). A landing
 * refreshes the world; `rejected` renders the public face.
 */
export const simMoveTogetherResultSchema = z.object({
  status: z.enum(["accompanied", "rejected"]).catch("rejected"),
  toStorySecond: z.number().nullable().catch(null),
  arrived: z.boolean().catch(false),
  drainShort: z.boolean().catch(false),
  code: z.string().catch(""),
  publicReason: z.string().catch(""),
  legalAlternatives: z.array(z.string()).catch([]),
});
export type SimMoveTogetherResult = z.infer<typeof simMoveTogetherResultSchema>;

/**
 * The `give_item` handoff outcome (slice 3): a success (`gave`) OR the public
 * refusal face (`rejected` — the primary isn't co-located, etc.). Both arrive
 * at 200 so the card reads the refusal instead of a flattened HTTP-error body.
 */
export const simGiveItemResultSchema = z.object({
  status: z.enum(["gave", "rejected"]).catch("rejected"),
  code: z.string().catch(""),
  publicReason: z.string().catch(""),
  legalAlternatives: z.array(z.string()).catch([]),
});
export type SimGiveItemResult = z.infer<typeof simGiveItemResultSchema>;

/**
 * The `do_activity` outcome (slice 3): a performed skip-style activity
 * (`performed`, with the settled `toStorySecond`) OR the public refusal face
 * (`rejected` — e.g. a claim conflict when a scene is standing). Both at 200.
 */
export const simDoActivityResultSchema = z.object({
  status: z.enum(["performed", "rejected"]).catch("rejected"),
  toStorySecond: z.number().nullable().catch(null),
  drainShort: z.boolean().catch(false),
  code: z.string().catch(""),
  publicReason: z.string().catch(""),
  legalAlternatives: z.array(z.string()).catch([]),
});
export type SimDoActivityResult = z.infer<typeof simDoActivityResultSchema>;
