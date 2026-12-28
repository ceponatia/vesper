import { writeContextualReply, type ContextualPlan } from "./chat-contextual-store";
import type { ContextualReceipt } from "@/contracts/turns/chat-contextual-receipt";
import { learnFromExchange } from "./chat-activity-learning";
import { readActivityEvidence } from "@/contracts/turns/chat-activity-evidence";
import { isOutOfCharacterOnly } from "@/contracts/turns/chat-conversation";
import { chatActivityReceiptSchema, type ActivityProof, type ChatActivityReceipt } from "@/contracts/turns/chat-intimate";
import type { ChatMessageMeta } from "@/contracts/turns/chat-message-meta";
import { db, type Db } from "../db";
import { activityBoundary, activityOpen, expireActivity, type ActivityTurn } from "./chat-intimate";
import { projectActivityContext } from "./chat-activity-context";
import { activitySource, closeActivityCut, linkActivityProof, readActivityCut, versionOf, type ActivityCut } from "./chat-activity-proof";
import { naturalActivityDirection, ownsActivityReply, prepareNaturalActivity, verifyActivitySpeech } from "./chat-activity-turn";

export interface ActivityHost {
  name: string;
  replyId: string;
  place: string;
  changedPlace: boolean;
  withinPlaceMove: boolean;
  competingQuestion: boolean;
  recipientPossessive?: "her" | "his" | "their";
}

type Input = Omit<ActivityTurn, "line" | "previous" | "withdrawal"> & {
  chatId: string;
  content: string;
  retake?: ChatMessageMeta;
};

interface ActivityPlan {
  cut: ActivityCut;
  receipt: ChatActivityReceipt;
  retake: boolean;
  proof: Omit<ActivityProof, "current">;
  host: ActivityHost;
}

export interface PreparedActivity {
  contextual?: ContextualPlan;
  plan?: ActivityPlan;
  receipt?: ChatActivityReceipt;
  direction?: string;
}

const unavailable = "No supported agreement, physical activity or observation. Leave the decision open.";

export async function prepareGuardedActivity(input: Input, host: ActivityHost): Promise<PreparedActivity> {
  const { chatId, partner, npc, guard, content, retake, facts } = input;
  const promptId = host.replyId === guard ? undefined : guard;
  if (isOutOfCharacterOnly(content)) return {};
  let cut = await readActivityCut({ chatId, partner, npc, promptId });
  if (cut.invalid || (promptId && cut.prompt !== content)) return { direction: unavailable };
  const previous = cut.receipt;
  const prior = previous?.proof;
  const place = versionOf(host.place);
  const moved = host.changedPlace || (!!prior && prior.place !== place);
  const prepared = (receipt: ChatActivityReceipt, proof: ActivityPlan["proof"]): PreparedActivity => ({
    plan: { cut, receipt, retake: !!retake, proof, host }, receipt,
    direction: ownsActivityReply(receipt) ? naturalActivityDirection(receipt) : undefined,
  });
  if (retake) {
    if (!retake.intimate || !previous || !prior || cut.rowId !== host.replyId ||
        prior.current.reply.trace !== retake.traceId || guard !== previous.guard) {
      return retake.intimate || retake.extra.intimate ? { direction: unavailable } : {};
    }
    const unsafe = cut.gap || !input.present || input.reset || moved ||
      (activityOpen(previous) && (activityBoundary(input, previous.focus) || !input.profile ||
        facts.occupied || facts.tired || facts.mood === "distressed" ||
        (previous.focus === "sniff" && !previous.sniff.condition && !facts.feetBare)));
    if (previous.scent !== facts.scent) delete previous.scent;
    if (unsafe) return { ...prepared(expireActivity(previous), { ...prior, context: {}, closed: true }), direction: unavailable };
    return prepared(previous, prior);
  }

  const evidence = readActivityEvidence({ speaker: partner, listener: npc, content, source: activitySource(guard, content) });
  if (!previous && !evidence.signals.size) return {};
  const reset = input.reset || (!!previous && cut.gap);
  const scene = projectActivityContext(prior?.context ?? {}, evidence, {
    presence: input.present ? "present" : "away", changedPlace: moved,
    withinPlaceMove: host.withinPlaceMove, reset, facts,
  });
  // Solo dialogue can display a question without explicitly naming the
  // player. Even that question takes priority over an unsolicited offer.
  const competingQuestion = previous?.result !== "offer" && (host.competingQuestion || !!cut.reply?.includes("?"));
  const immediate = !cut.gap && !moved && !competingQuestion;
  const receipt = prepareNaturalActivity({
    ...input, previous, scene, reset, evidence,
    competingQuestion,
    recipientPossessive: host.recipientPossessive,
    offer: previous && cut.reply ? {
      reply: cut.reply, revision: previous[previous.focus].revision, guard: previous.guard,
      immediate: !cut.gap, sameScene: !moved && !reset, currentTake: !cut.gap, npcName: host.name,
    } : undefined,
  });
  const withdrawn = evidence.signals.has("stop") || receipt.line === "stop";
  // Consume the single answer window even if narration fails and the
  // unanswered prompt is later deleted. Expiry does not assert refusal.
  const expiredOffer = previous?.result === "offer" && receipt.sniff.phase === "withdrawn";
  if (cut.wasOpen && (receipt.result === "stop" || withdrawn || expiredOffer)) {
    cut = await closeActivityCut(cut, withdrawn);
    if (withdrawn && cut.gap && previous && !activityOpen(previous)) {
      const role = previous.focus === "sniff" ? "actor" : "recipient";
      receipt[previous.focus][role].refused = true;
      receipt.result = "stop";
    }
  }
  const learning = learnFromExchange(receipt, previous, evidence, {
    heard: input.present && !scene.context.separated && !evidence.degraded,
    content, immediate,
  });
  return prepared(receipt, {
    v: 1, place, context: scene.context, ...learning,
    authority: previous && activityOpen(previous) && receipt.focus === previous.focus ? prior?.authority ?? [] : [],
  });
}

/** The writer uses this SAME transaction. Lock and re-read both the evidence
 * and the revision that supplied the prepared decision after the stream. */
export async function writeActivityReply(
  prepared: PreparedActivity,
  reply: { text: string; trace: string; take: string | null; complete: boolean },
  write: (client: Pick<Db, "execute" | "update">, receipt?: ChatActivityReceipt, contextual?: ContextualReceipt) => Promise<void>,
) {
  const { plan, contextual } = prepared;
  if (contextual) return writeContextualReply(contextual, reply, (tx, result) => write(tx, undefined, result));
  if (!plan) {
    await write(db());
    return true;
  }
  const { cut, host, retake } = plan;
  return db().transaction(async tx => {
    const fresh = await readActivityCut(cut.key, tx);
    if (fresh.invalid || fresh.stamp !== cut.stamp || cut.invalid) {
      // Never overwrite a take changed while rendering. A new reply may
      // remain visible, but cannot carry a stale grant into the next send.
      if (!retake) await write(tx);
      return false;
    }
    if (!reply.complete) {
      await write(tx, retake && cut.receipt ? expireActivity(cut.receipt) : undefined);
      return true;
    }
    const receipt = verifyActivitySpeech(plan.receipt, reply.text, host.name);
    const current = {
      prompt: cut.key.promptId && cut.prompt !== undefined ? activitySource(cut.key.promptId, cut.prompt) : undefined,
      reply: { ...activitySource(host.replyId, reply.text), trace: reply.trace, take: reply.take },
    };
    const proof = { ...plan.proof, authority: [...plan.proof.authority], current };
    await write(tx, chatActivityReceiptSchema.parse(linkActivityProof(receipt, proof, retake)));
    return true;
  });
}
