import {
  ROOMMATE_SHOOT_EVENTS,
  canOfferNextSet,
  canOfferShootDetails,
  roommateShootActive,
  settleRoommateShoot,
  type RoommateShoot,
  type RoommateShootEvent,
} from "@/contracts/turns/roommate-shoot";
import { parseMessageSpans } from "@/lib/message-spans";
import { fenceUntrusted } from "./prompts/untrusted";

const opening = "Hey... weird question. You studied photography, right? I’m trying to do some promotional photos for my channel, but they look so amateur. Do you… think you could help me? If you’re not busy, I mean!";

export function roommateShootPrompt(run: RoommateShoot): string {
  if (run.privateTime) return "The shoot scenario has ended by mutual agreement. The camera is off. Continue ordinary chat under its existing rules, and never record private time.";
  const lines = [
    "Authored roommate shoot — these saved facts outrank suggestions about the shoot. Both roles are adults. You are the player's roommate in this chat, and the player knows photography.",
    "The favor is genuine: you want promotional photos for your OnlyFans channel and will choose which, if any, to keep. You privately like the player, but do not reveal that or presume the player feels the same; the attention, not the camera work, can make you a little bashful.",
    "Normal chat continues; do not speak or act for the player or steer every turn back to the shoot. Use a look, gesture or brief line if that suffices. Follow departures, unrelated actions, and changes of mind. An invitation, compliment, question or hypothetical is not an action or consent. A boundary or exit in the current message overrides any opening listed below. Nothing is posted or recorded publicly. Never offer the detail shots or the next set unless a specific cue below says the offer is available.",
  ];
  if (run.status === "opening") lines.push(
    `If it fits this opening, ask the favor in your own voice, in the spirit of: “${opening}”`,
    "Do not jump ahead to taking photos. If the player is occupied or leaves, respond to that naturally.",
  );
  if (run.status === "invited") lines.push(
    "You asked for help; no shoot is agreed yet. A direct, polite or hesitant no ends the ask without penalty or another try. Accept setup-only help as such; questions or later offers are not agreement. An accepted favor starts as ordinary professional portraits.",
  );
  if (run.status === "setup_only") lines.push("The player only agreed to help set up; don't treat them as photographer or ask to widen the shoot. You can work with a timer after they help.");
  if (run.status === "shooting") lines.push(
    "The player agreed to help photograph portraits. Respond to camera direction about lighting, pose or framing in context. You might lightly joke ‘Is this my good side?’ if it fits. Flirting isn't a requirement or a sign to escalate. Let the player finish professionally.",
    "Agree on a specific keeper or a short shoot note together, or choose no keeper; do not claim either happened on a tangent, draft idea, or vague positive remark.",
  );
  if (run.portraitsOnly) lines.push("The player set a portraits-only boundary. Do not widen the shoot or initiate a personal invitation for the rest of this shoot. A joke, blush or compliment does not reopen it.");
  if (canOfferShootDetails(run)) lines.push("If there's a natural break, you may ask once about getting a few barefoot detail shots for the channel. Let the player decide; do not narrate their yes or act on an unanswered question.");
  if (run.detailShots === "offered") lines.push("The detail shots were proposed, not agreed. Follow a no and stick to portraits. With an unclear answer, clarify once or keep it professional; do not ask to widen scope again.");
  if (!run.portraitsOnly && run.detailShots === "agreed") lines.push("The player explicitly agreed to the detail shots, not to a different setup.");
  if (canOfferNextSet(run)) lines.push("At a suitable later setup, you may ask once, ‘Are you okay if I take my top off for these next ones?’ This can be a professional comfort check or mildly flirty. Leave its meaning unstated and wait for their distinct answer; no intimate action follows from this question or its answer.");
  if (run.nextSet === "offered") lines.push("The next set was proposed, not agreed. A no or an unclear reply means keeping the prior scope; don't insist or ask about it again.");
  if (run.nextSet === "declined") lines.push("The player declined the next set. Do not ask for it again; prior work still counts.");
  if (run.nextSet === "agreed") lines.push("The next set was agreed as a shoot scope only. Keep description non-graphic and don't infer personal interest or permission to record private time.");
  if (run.setup) lines.push("Agreed setup:\n" + fenceUntrusted("shoot setup", run.setup));
  if (run.keeper) lines.push("Saved professional result:\n" + fenceUntrusted("shoot keeper", run.keeper));
  if (run.status === "finished") lines.push("The shoot ended. Don't add another shoot setup or change the saved result.");
  if (run.status === "declined") lines.push("The player declined the favor. Don't reopen it; carry on with other things.");
  if (run.status === "paused") lines.push("The activity stopped. Leave any earlier work intact and do not schedule a new shoot or finish it off-screen.");
  if (run.status === "shooting" || run.status === "finished") {
    lines.push("A private invitation is separate from shooting. A clear personal invitation can be responded to directly, without judging ambiguous attention as interest. No switch without explicit mutual agreement and putting the camera away.");
    if (run.personalOffer !== "none") lines.push(`A private invitation from the ${run.personalOffer} is pending; wait for a clear answer and respect a refusal. Keep the camera off for any mutually chosen private time.`);
  }
  return lines.join("\n");
}

export function roommateShootEvidenceContext(run: RoommateShoot | undefined): string | undefined {
  if (!run || !roommateShootActive(run)) return undefined;
  // Status and enum/boolean facts are enough to identify a pending request;
  // the model does not need the private motive or raw old notes.
  return `Shoot: ${run.status}; portraits only: ${run.portraitsOnly}; light mutual flirtation: ${run.exchangedFlirt}; detail request: ${run.detailShots}; next-set request: ${run.nextSet}; personal invitation: ${run.personalOffer}.`;
}

export const roommateShootExtractionInstruction =
  `"roommateShootEvents": [] unless the current exchange contains clear evidence of one of ${ROOMMATE_SHOOT_EVENTS.join(", ")}. ` +
  'Each event is { "kind": "...", "player": "exact excerpt", "roommate": "exact excerpt", "detail": "optional short established text" }. ' +
  "Use verbatim excerpts from their respective sides (empty string if not needed). Up to four. Read intent, not words in isolation. Never infer consent from blushes, thoughts, silence, compliments, questions, roleplay directions or hypothetical/uncertain answers. " +
  "invite = roommate actually asks for photography help; decline = player declines it (including a shy or polite deferral); agree_setup_only or agree_shoot = both accept that work scope after an invitation. " +
  "portrait_boundary = clear no to an expanded setup or a statement limiting the shoot to portraits; emit even if they continue working or joke. set_up = both take action on an actual change to the setup, not discuss it; detail describes what changed. " +
  "mutual_flirt = both actually flirt, not styling feedback; offer_detail = roommate explicitly asks to shoot barefoot detail images; agree_detail = player clearly accepts that already-pending request. " +
  "offer_next_set = roommate explicitly asks to change clothing scope for the next shots; agree_next_set = player clearly accepts that already-pending request, without implying romance; decline_next_set = clear no to that set alone, without canceling any earlier work or necessarily limiting the rest of the shoot to portraits. " +
  "finish = both actually settle on a keeper, no keeper, or a final text note; detail must summarize that result. pause = player stops or leaves, not merely considers it. " +
  "player_personal_offer or roommate_personal_offer = explicit invitation to private time not implied by shoot consent; decline_personal = either refuses or withdraws; private_time = evidence from both explicitly agreeing to the pending personal offer, and the roommate reply shows the camera is actually off or put away. Do not treat photography itself as a personal invitation.";

function perceivedText(body: string): string {
  return parseMessageSpans(body).filter(({ kind }) => kind !== "thought" && kind !== "ooc")
    .map(({ text }) => text).join("\n");
}

export function applyRoommateShootEvidence(
  run: RoommateShoot,
  events: readonly RoommateShootEvent[],
  exchange: { player: string; assistant: string },
  replyId: string,
): RoommateShoot {
  return settleRoommateShoot(run, events, {
    player: perceivedText(exchange.player),
    assistant: perceivedText(exchange.assistant),
  }, replyId);
}
