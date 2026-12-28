import { closeContextualTurn, resolveContextualTurn, type ContextualState } from "@vesper/simulation-core/activities";
import { diag } from "@/contracts/diagnostics";
import { readActivityEvidence } from "@/contracts/turns/chat-activity-evidence";
import { readContextualEvidence } from "@/contracts/turns/chat-contextual-reader";
import {
  CONTEXTUAL_EXCHANGE_LIMIT, contextualReceiptSchema, type ContextualReceipt,
} from "@/contracts/turns/chat-contextual-receipt";
import type { ContextualSpeech } from "@/contracts/turns/chat-contextual-speech";
import { db, type Db } from "../db";
import { activitySource, versionOf } from "./chat-activity-proof";
import type { ContextualPilot } from "./chat-contextual-pilot";
import { closeContextualCut, readContextualCut, type ContextualCut, type ContextualKey } from "./chat-contextual-proof";
import { contextualDirection, contextualRequiresSpeech, contextualSpeech, contextualVisible } from "./chat-contextual-visible";
import type { ChatIntimateFacts } from "./chat-intimate-facts";

export interface ContextualPlan {
  cut: ContextualCut;
  state: ContextualState;
  speech?: ContextualSpeech;
  place: string;
}

interface Host extends ContextualKey {
  content: string;
  facts: ChatIntimateFacts;
  regard: number;
  due: boolean;
  present: boolean;
  place: string;
  moved: boolean;
  question?: string | null;
  conversationUnavailable: boolean;
  retakeTrace?: string;
}

export async function prepareContextualTurn(host: Host, pilot: ContextualPilot) {
  const { player, npc, content, facts, sink, question } = host;
  const defer = () => {
    sink.push(diag("warn", "chat.contextual.unverified", "No verified contextual transition."));
    return { direction: "Continue the conversation without establishing an agreement or a new activity." };
  };
  let cut = await readContextualCut(host);
  if (!cut || cut.source.version !== versionOf(content)) return defer();
  const prior = cut.prior;
  const previous = prior?.state;
  const c = previous?.commitment;
  const place = versionOf(host.place);
  const reset = host.moved || (!!prior && prior.place !== place);
  const occupied = pilot.occupied || facts.occupied || host.due;
  const scene = { present: host.present, permitted: pilot.permitted, access: pilot.access, occupied };
  let state: ContextualState;
  let speech: ContextualSpeech | undefined;
  if (host.retake) {
    // A render-only retake cannot call the reader or re-rank the opportunity.
    if (cut.stale || !prior || !previous || prior.history.at(-1)?.reply.trace !== host.retakeTrace ||
        reset || !host.present || !pilot.permitted || (prior.speech &&
          (occupied || facts.tired || facts.mood === "distressed" || !pilot.access.includes(prior.speech.action)))) return defer();
    state = previous;
    speech = prior.speech;
  } else {
    const stop = c && readActivityEvidence({
      source: cut.source, speaker: player, listener: npc, content,
    }).signals.has("stop");
    const full = prior && prior.history.length >= CONTEXTUAL_EXCHANGE_LIMIT;
    if (cut.stale || full) {
      if (c && (full || stop)) await closeContextualCut(cut, !!stop);
      return defer();
    }
    const pending = c && !reset && !["expired", "cancelled", "interrupted"].includes(c.phase)
      ? [{ id: c.id, action: c.action, phase: c.phase, condition: c.conditions[0] }] : [];
    const evidence = readContextualEvidence({
      player, npc, source: cut.source, content, present: scene.present, question,
      pending, history: reset ? [] : cut.history,
      objects: pilot.access.map(action => ({
        action, id: action, holder: reset ? undefined : previous?.physical.find(p => p.object === action)?.holder,
      })),
      known: previous?.knowledge.map(({ action, positive }) => ({ action, positive })),
    }, pilot.reader, sink);
    const unanswered = cut.question && prior?.speech?.phase !== "offered";
    state = resolveContextualTurn({
      previous, player, npc, source: cut.source, observations: evidence.observations,
      scene, reset, degraded: !!evidence.degraded,
      competingQuestion: host.conversationUnavailable || !!question || !!unanswered,
      motive: {
        interests: pilot.interests, goal: pilot.goal, initiative: facts.traits.confidence,
        mood: facts.mood === "relaxed" ? "warm" : facts.mood, tired: facts.tired, regard: host.regard,
      },
    });
    // A malformed or unavailable reader cannot override a deterministic stop.
    if (stop && previous && c && ["offered", "conditional", "accepted", "started"].includes(c.phase)) {
      state = { ...closeContextualTurn(previous, true), source: cut.source, choice: "respond" };
    }
    const phase = state.commitment?.phase;
    if (c && c.phase !== phase && (phase === "cancelled" || phase === "interrupted" || phase === "expired")) {
      cut = await closeContextualCut(cut, phase !== "expired");
      if (!cut) return defer();
    }
    speech = contextualSpeech(state, (facts.traits.confidence ?? 0) >= 70 ? "warm" : "plain");
    if (!speech && contextualRequiresSpeech(state)) return defer();
  }
  return {
    contextual: { cut, state, speech, place },
    direction: speech ? contextualDirection(speech) : undefined,
  };
}

export async function writeContextualReply(
  plan: ContextualPlan,
  reply: { text: string; trace: string; take: string | null; complete: boolean },
  write: (client: Pick<Db, "execute" | "update">, receipt?: ContextualReceipt) => Promise<void>,
) {
  const { cut, state, speech, place } = plan;
  const { key } = cut;
  return db().transaction(async tx => {
    const fresh = await readContextualCut(key, tx);
    if (!fresh || fresh.stamp !== cut.stamp || !reply.complete || (speech && !contextualVisible(speech, reply.text))) {
      key.sink.push(diag("warn", "chat.contextual.unsettled", "No current visible proof for this decision."));
      // A failed retake cannot overwrite a settled decision with an invalid take.
      if (key.retake) return false;
      await write(tx);
      return fresh?.stamp === cut.stamp;
    }
    const history = [...(cut.prior?.history ?? [])];
    if (key.retake) history.pop();
    history.push({
      prompt: cut.source,
      reply: { ...activitySource(key.replyId, reply.text), trace: reply.trace, take: reply.take },
    });
    const receipt = contextualReceiptSchema.parse({ v: 1, state, speech, place, history });
    await write(tx, receipt);
    return true;
  });
}
