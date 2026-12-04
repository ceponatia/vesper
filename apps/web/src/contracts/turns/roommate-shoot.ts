import { z } from "zod";

export const ROOMMATE_SHOOT_ID = "roommate-shoot-v1";

export const roommateShootSchema = z.object({
  version: z.literal(1),
  status: z.enum(["opening", "invited", "declined", "setup_only", "shooting", "paused", "finished"]),
  exchangedFlirt: z.boolean(),
  portraitsOnly: z.boolean(),
  detailShots: z.enum(["not_offered", "offered", "agreed"]),
  nextSet: z.enum(["not_offered", "offered", "agreed", "declined"]),
  setup: z.string().max(180),
  keeper: z.string().max(180),
  personalOffer: z.enum(["none", "player", "roommate"]),
  privateTime: z.boolean(),
  lastReplyId: z.string(),
});

export type RoommateShoot = z.infer<typeof roommateShootSchema>;

export function initialRoommateShoot(): RoommateShoot {
  return {
    version: 1,
    status: "opening",
    exchangedFlirt: false,
    portraitsOnly: false,
    detailShots: "not_offered",
    nextSet: "not_offered",
    setup: "",
    keeper: "",
    personalOffer: "none",
    privateTime: false,
    lastReplyId: "",
  };
}

export const ROOMMATE_SHOOT_EVENTS = [
  "invite", "decline", "agree_setup_only", "agree_shoot", "portrait_boundary",
  "set_up", "mutual_flirt", "offer_detail", "agree_detail", "offer_next_set",
  "agree_next_set", "decline_next_set", "finish", "pause", "player_personal_offer", "roommate_personal_offer",
  "decline_personal", "private_time",
] as const;

const roommateShootEventSchema = z.object({
  kind: z.enum(ROOMMATE_SHOOT_EVENTS),
  player: z.string().max(240),
  roommate: z.string().max(240),
  detail: z.string().max(180).optional(),
});

export const roommateShootEventsSchema = z.array(roommateShootEventSchema).max(4).catch([]).optional();
export type RoommateShootEvent = z.infer<typeof roommateShootEventSchema>;

export function roommateShootActive(run: RoommateShoot): boolean {
  return run.status !== "declined" && run.status !== "paused" && !run.privateTime;
}

export function canOfferShootDetails(run: RoommateShoot): boolean {
  return run.status === "shooting" && run.exchangedFlirt && !run.portraitsOnly && run.detailShots === "not_offered";
}

export function canOfferNextSet(run: RoommateShoot): boolean {
  return run.status === "shooting" && !run.portraitsOnly && run.detailShots === "agreed" && run.nextSet === "not_offered";
}

const containsEvidence = (source: string, excerpt: string) =>
  excerpt.trim().length > 0 && source.includes(excerpt.trim());

const priority: readonly RoommateShootEvent["kind"][] = [
  "pause", "decline", "portrait_boundary", "decline_next_set", "decline_personal", "private_time",
];

function rank(event: RoommateShootEvent): number {
  const index = priority.indexOf(event.kind);
  return index === -1 ? priority.length : index;
}

/**
 * The extractor reports evidence, never an outcome. Each proposal is checked
 * against the start-of-turn state: no same-turn chains that offer AND accept a
 * new scope, no inferred photography or intimate consent. Excerpts are only
 * evidence checks and never enter the persisted run.
 */
export function settleRoommateShoot(
  run: RoommateShoot,
  events: readonly RoommateShootEvent[],
  exchange: { player: string; assistant: string },
  replyId: string,
): RoommateShoot {
  if (!roommateShootActive(run) || run.lastReplyId === replyId) return run;
  for (const event of [...events].sort((a, b) => rank(a) - rank(b))) {
    const player = containsEvidence(exchange.player, event.player);
    const roommate = containsEvidence(exchange.assistant, event.roommate);
    const detail = event.detail?.trim() ?? "";
    const shooting = run.status === "shooting";
    const working = shooting || run.status === "setup_only";
    const afterWork = shooting || run.status === "finished";
    let change: Partial<RoommateShoot> | undefined;
    switch (event.kind) {
      case "invite":
        if (run.status === "opening" && roommate) change = { status: "invited" };
        break;
      case "decline":
        if (run.status === "invited" && player) change = { status: "declined" };
        break;
      case "agree_setup_only":
        if (run.status === "invited" && player && roommate) change = { status: "setup_only", portraitsOnly: true };
        break;
      case "agree_shoot":
        if (run.status === "invited" && player && roommate) change = { status: "shooting" };
        break;
      case "portrait_boundary":
        if ((run.status === "invited" || working) && player) {
          change = {
            portraitsOnly: true,
            personalOffer: "none",
            detailShots: run.detailShots === "agreed" ? "agreed" : "not_offered",
            nextSet: run.nextSet === "not_offered" ? "not_offered" : "declined",
          };
          // A boundary can come in the acceptance itself, but is not acceptance
          // on its own. Apply a concurrent, supported scoped yes and nothing else.
          if (run.status === "invited" && events.some((e) => e.kind === "agree_shoot" &&
            containsEvidence(exchange.player, e.player) && containsEvidence(exchange.assistant, e.roommate))) {
            change.status = "shooting";
          }
        }
        break;
      case "set_up":
        if (working && player && roommate && detail) change = { setup: detail };
        break;
      case "mutual_flirt":
        if (shooting && !run.portraitsOnly && player && roommate) change = { exchangedFlirt: true };
        break;
      case "offer_detail":
        if (canOfferShootDetails(run) && roommate) change = { detailShots: "offered" };
        break;
      case "agree_detail":
        if (shooting && !run.portraitsOnly && run.detailShots === "offered" && player) change = { detailShots: "agreed" };
        break;
      case "offer_next_set":
        if (canOfferNextSet(run) && roommate) change = { nextSet: "offered" };
        break;
      case "agree_next_set":
        if (shooting && !run.portraitsOnly && run.detailShots === "agreed" && run.nextSet === "offered" && player) {
          change = { nextSet: "agreed" };
        }
        break;
      case "decline_next_set":
        if (shooting && player && (run.nextSet === "offered" || run.nextSet === "agreed")) change = { nextSet: "declined" };
        break;
      case "finish":
        if (working && player && roommate && detail) change = { status: "finished", keeper: detail };
        break;
      case "pause":
        if (run.status !== "finished" && player) change = { status: "paused", personalOffer: "none" };
        break;
      case "player_personal_offer":
        if (afterWork && player) change = { personalOffer: "player" };
        break;
      case "roommate_personal_offer":
        if (afterWork && !run.portraitsOnly && roommate) change = { personalOffer: "roommate" };
        break;
      case "decline_personal":
        if (run.personalOffer !== "none" && (player || roommate)) change = { personalOffer: "none" };
        break;
      case "private_time":
        if (afterWork && run.personalOffer !== "none" && player && roommate &&
            !(run.portraitsOnly && run.personalOffer === "roommate")) {
          change = { status: run.status === "finished" ? "finished" : "paused", privateTime: true, personalOffer: "none" };
        }
        break;
    }
    if (change) return { ...run, ...change, lastReplyId: replyId };
  }
  return run;
}
