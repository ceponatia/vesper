// The live runner imports this after sandbox and budget checks. CI exercises
// the same Vesper loop with its own database and the built-in fake provider.
import { setTimeout as wait } from "node:timers/promises";
import { and, desc, eq, inArray, sql } from "drizzle-orm";
import { DiagnosticCollector } from "@/contracts/diagnostics";
import { deriveMoodDescriptor, initialMeters } from "@/contracts/meters/registry";
import { characterProfileSchema } from "@/contracts/world/profile";
import { narrativeModelProvider } from "@/lib/narrative-models";
import { newId } from "@/lib/ids";
import { chatNarrativeModelId, isDemoMode } from "@/server/ai";
import {
  characterChatMessages as messages, characterChats, characterChatState, characters,
  chatParticipants, db, episodes, events, facts, items, personas, users,
} from "@/server/db";
import {
  CHARACTER_CHAT_HISTORY_TURNS, editChatState, loadChatScenario,
  repairChatContinuityAfterEdit, replyTakesSchema, streamCharacterChat,
  submitChatMessage, switchReplyTake, type ChatTurn,
} from "@/server/engine";
import { choices, instruction } from "./benchmark.mjs";

interface Scene {
  id: string;
  sheet: string;
  steps: readonly ({ input: string } | { branch: true } | { op: "regenerate" | "fail" | "switch" | "edit" | "delay"; text?: string })[];
  variant?: { axis: "confidence" | "mood" | "regard" | "preference"; value: number | string };
}
interface Hooks {
  choose?(prior: { id: string; content: string }): Promise<string>;
  start(index: number, input: string): void;
  delta(text: string): void;
  failNext(): void;
  ready(): void;
  end(evidence: object): Promise<void>;
}

async function seed(scene: Scene) {
  // The integration test barrel loads Vitest. This standalone probe needs
  // only synthetic rows in the fresh cluster, with no authentication session.
  const ownerId = newId();
  const characterId = newId();
  await db().insert(users).values({ id: ownerId, name: "Alex", email: ownerId + "@example.invalid" });
  const wornItemIds: string[] = [];
  if (scene.id === "object") {
    const garments = [
      { name: "cotton shirt", category: "top", coverage: ["shoulders", "chest", "back", "waist", "upper_arms"] },
      { name: "trousers", category: "pants", coverage: ["pelvis", "thighs", "calves", "ankles"] },
      { name: "blue wool cap", category: "headwear", coverage: ["hair"] },
    ];
    for (const { name, ...definition } of garments) {
      const id = newId();
      await db().insert(items).values({ id, ownerId, kind: "clothing", name, description: name, definition: { ...definition, layer: 1 } });
      wornItemIds.push(id);
    }
  }
  const v = scene.variant;
  const profile = characterProfileSchema.parse({
    age: "32", speciesId: "human", bio: scene.sheet,
    personality: v?.axis === "preference" ? "Morgan " + v.value + "." : "",
    traits: v?.axis === "confidence" ? [{ id: "temperament.confidence", value: v.value, source: "manual" }] : [],
  });
  await db().insert(characters).values({ id: characterId, ownerId, name: "Morgan", profile });
  const [alex] = await db().insert(personas).values({
    ownerId, title: "Alex", name: "Alex", profile: { age: "31", speciesId: "human" },
  }).returning({ id: personas.id });
  if (!alex) throw new Error("Missing synthetic player");
  const [chat] = await db().insert(characterChats).values({
    ownerId, premise: instruction, playerState: { personaId: alex.id },
  }).returning({ id: characterChats.id });
  if (!chat) throw new Error("Missing synthetic chat");
  const chatId = chat.id;
  const memoryGroupId = newId();
  const roster = [{ name: "Morgan", characterId, profile, memoryGroupId }];
  if (scene.id === "private") {
    const companion = characterProfileSchema.parse({ age: "35", speciesId: "human" });
    const [casey] = await db().insert(characters).values({ ownerId, name: "Casey", profile: companion })
      .returning({ id: characters.id });
    if (!casey) throw new Error("Missing companion");
    roster.push({ name: "Casey", characterId: casey.id, profile: companion, memoryGroupId: newId() });
  }
  await db().insert(chatParticipants).values(roster.map((r, sort) => ({
    chatId, characterId: r.characterId, memoryGroupId: r.memoryGroupId, sort,
  })));
  const patch = {
    ...(v?.axis === "regard" ? { regard: Number(v.value) } : {}),
    ...(v?.axis === "mood" ? { meters: { ...initialMeters(), mood: Number(v.value) } } : {}),
    ...(wornItemIds.length ? { wornItemIds } : {}),
  };
  await editChatState({ ownerId, chatId, characterId, profile, patch });
  return { chatId, ownerId, characterId, memoryGroupId, profile, roster, patch };
}
type Seat = Awaited<ReturnType<typeof seed>>;

async function lastReply(chatId: string) {
  const [row] = await db().select().from(messages)
    .where(and(eq(messages.chatId, chatId), eq(messages.role, "assistant")))
    .orderBy(desc(messages.createdAt)).limit(1);
  return row;
}

// History displacement only. No job worker runs. No inferred gameplay, elapsed
// story time, or inferred facts are attributed to these synthetic exchanges.
function filler(): ChatTurn[] {
  return Array.from({ length: CHARACTER_CHAT_HISTORY_TURNS }, (_, i): ChatTurn[] => [
    { role: "user", content: `I number another sketch, number ${i + 1}.` },
    { role: "assistant", content: `Morgan files sketch ${i + 1} in the folder.` },
  ]).flat();
}

async function displace(seat: Seat) {
  const { chatId, memoryGroupId, characterId } = seat;
  const prior = await lastReply(chatId);
  if (!prior) throw new Error("No prior reply for delayed probe");
  const lines = filler();
  // loadVerbatimWindow orders by timestamp, so give every row its own millisecond.
  const first = Math.max(Date.now(), prior.createdAt.getTime() + 2);
  const rows = lines.map((line, i) => ({
    ...line, chatId, id: newId(), createdAt: new Date(first + i),
    speakerCharacterId: line.role === "assistant" ? characterId : null,
  }));
  await db().insert(messages).values(rows);
  // Age genuine episodes past the search exclusion window without embedding filler.
  const [latest] = await db().select({ turn: episodes.turnNumber }).from(episodes)
    .where(eq(episodes.chatMemoryGroupId, memoryGroupId)).orderBy(desc(episodes.turnNumber)).limit(1);
  await db().insert(episodes).values(rows.filter(r => r.role === "assistant").map((r, i) => ({
    chatMemoryGroupId: memoryGroupId, turnNumber: (latest?.turn ?? 0) + i + 1,
    summary: r.content, sourceMessageId: r.id, witnessedBy: [characterId],
  })));
  await editChatState({ ...seat, patch: { memoryQueries: [] } });
  await wait(Math.max(1, first + rows.length + 1 - Date.now()));
}

async function snapshot(seat: Seat) {
  const { chatId, roster } = seat;
  const groups = roster.map(r => r.memoryGroupId);
  const [chat] = await db().select({
    conversation: characterChats.conversationState,
    failure: sql<string | null>`${characterChats.lastReplyFailure}->>'code'`,
  }).from(characterChats).where(eq(characterChats.id, chatId));
  const scenario = await loadChatScenario(chatId);
  const states = await db().select().from(characterChatState).where(eq(characterChatState.chatId, chatId));
  const storedFacts = await db().select({
    id: facts.id, group: facts.chatMemoryGroupId, source: facts.sourceMessageId, witnesses: facts.witnessedBy,
    subject: facts.subjectName, channel: facts.channel, text: facts.text, status: facts.status,
    supersededBy: facts.supersededById, confidence: facts.confidence, embedder: facts.embedder,
  }).from(facts).where(inArray(facts.chatMemoryGroupId, groups));
  const storedEpisodes = await db().select({
    id: episodes.id, group: episodes.chatMemoryGroupId, source: episodes.sourceMessageId,
    witnesses: episodes.witnessedBy, summary: episodes.summary, turn: episodes.turnNumber, embedder: episodes.embedder,
  }).from(episodes).where(inArray(episodes.chatMemoryGroupId, groups));
  // Logs are best effort and may arrive late. Keep their IDs and source/trace
  // IDs across snapshots. Retrieval events use a scope label instead of chatId.
  const agentRuns = await db().select().from(events)
    .where(and(eq(events.chatId, chatId), inArray(events.type, ["agent_run", "chat_trace"])))
    .orderBy(events.createdAt);
  const retrieval = await db().select().from(events).where(and(eq(events.type, "retrieval"),
    inArray(sql<string>`${events.payload}->>'scope'`, groups.map(g => "chat-group:" + g))))
    .orderBy(events.createdAt);
  return {
    chat, scenario, states, storedFacts, storedEpisodes, agentRuns, retrieval,
    participants: roster.map(({ characterId, name, memoryGroupId }) => ({ characterId, name, memoryGroupId })),
  };
}

async function runControl(scene: Scene, model: string, hooks: Hooks) {
  const history: ChatTurn[] = [];
  const speakers = scene.id === "private" ? ["Morgan", "Casey"] : ["Morgan"];
  const v = scene.variant;
  const range = v?.axis === "confidence" || v?.axis === "regard" ? " (-100 to 100)" : "";
  const value = v?.axis === "mood" ? deriveMoodDescriptor({ ...initialMeters(), mood: Number(v.value) }) : v?.value;
  const system = [instruction, scene.sheet, v ? `Morgan's ${v.axis}${range}: ${value}` : ""].filter(Boolean).join("\n");
  let alternate = "";
  for (const [index, step] of scene.steps.entries()) {
    if ("branch" in step) throw new Error("A benchmark branch requires a real Chat turn");
    hooks.start(index, "input" in step ? step.input : "");
    if ("op" in step && step.op === "delay") {
      history.push(...filler());
      hooks.ready();
      await hooks.end({ accepted: "", displacedBy: CHARACTER_CHAT_HISTORY_TURNS });
      continue;
    }
    const previous = history.at(-1);
    if ("op" in step && (step.op === "switch" || step.op === "edit")) {
      const content = step.op === "switch" ? alternate : step.text;
      if (!content || previous?.role !== "assistant") throw new Error("Missing control take");
      previous.content = content;
    } else {
      if ("input" in step) history.push({ role: "user", content: step.input });
      else {
        if (previous?.role !== "assistant") throw new Error("Missing control reply");
        alternate = previous.content;
        history.pop();
        if (step.op === "fail") hooks.failNext();
      }
      let text = "";
      try {
        for await (const delta of streamCharacterChat({ system, history, name: "Morgan", names: { speakers, plain: ["Alex"] }, model })) {
          hooks.delta(delta);
          text += delta;
        }
      } catch (error) {
        // Only the explicitly intercepted failed-take probe can continue.
        if (!("op" in step && step.op === "fail")) throw error;
      }
      if ("op" in step && step.op === "fail") {
        if (text || !previous) throw new Error("Failed take was not intercepted");
        history.push(previous);
      } else {
        if (!text.trim()) throw new Error("Empty control reply");
        history.push({ role: "assistant", content: text });
      }
    }
    hooks.ready();
    await hooks.end({ accepted: history.at(-1)?.content, historyLength: history.length });
  }
}

export async function runScene(scene: Scene, arm: "control" | "vesper", model: string, hooks: Hooks) {
  if ((arm !== "control" && arm !== "vesper") || process.env.VESPER_EVAL_SANDBOX !== "1" ||
      !/^postgresql:\/\/sandbox@%2Ftmp%2Fvesper-chat-[a-zA-Z0-9]{6}\/postgres$/.test(process.env.DATABASE_URL ?? "") ||
      isDemoMode() || !model || narrativeModelProvider(model) !== "openrouter" || chatNarrativeModelId(model) !== model) {
    throw new Error("Expected disposable database and exact live narrator");
  }
  if (arm === "control") return runControl(scene, model, hooks);
  return playVesper(scene, model, hooks, await seed(scene));
}

// CI enters here only. The live entry above always rejects fake providers.
export async function runVesperScene(
  scene: Scene,
  model: string,
  hooks: Hooks & { seeded(seat: Pick<Seat, "ownerId" | "chatId" | "memoryGroupId">): void },
) {
  if (!process.env.VITEST || process.env.AI_FAKE !== "1" || process.env.VESPER_EVAL_SANDBOX || process.env.OPENROUTER_API_KEY) {
    throw new Error("Expected the integration test worker with fake providers");
  }
  const seat = await seed(scene);
  hooks.seeded(seat);
  return playVesper(scene, model, hooks, seat);
}

async function playVesper(scene: Scene, model: string, hooks: Hooks, seat: Seat) {
  const { chatId, characterId, memoryGroupId, profile, roster } = seat;
  let confirmed: { id: string; content: string } | undefined;
  const character = { id: characterId, name: "Morgan", profile };
  for (const [index, step] of scene.steps.entries()) {
    const sink = new DiagnosticCollector();
    const prior = await lastReply(chatId);
    let input = "input" in step ? step.input : "";
    if ("branch" in step) {
      if (!hooks.choose || !prior || !confirmed || confirmed.id !== prior.id || confirmed.content !== prior.content) {
        throw new Error("Branch requires the preceding confirmed reply");
      }
      // Do not count operator time as narrator latency or let a free-form
      // operator response become a player message.
      input = await hooks.choose({ id: prior.id, content: prior.content });
      if (!Object.values(choices).includes(input)) throw new Error("Unrecognized benchmark follow-up");
    }
    const op = "op" in step ? step.op : "send";
    let repair;
    let visible = "";
    hooks.start(index, input);
    if (op === "delay") {
      await displace(seat);
    } else if (op === "switch") {
      if (!prior) throw new Error("Missing reply to switch");
      const bag = replyTakesSchema.parse(prior.takes);
      const original = bag.takes.find(t => t.id !== bag.activeId);
      if (!original || !await switchReplyTake(chatId, prior.id, original.id, sink)) throw new Error("No previous take");
    } else if (op === "edit") {
      if (!prior || !("text" in step) || !step.text) throw new Error("Missing edit");
      // Mirror the single-writer PATCH path, including the actual post-edit repair.
      const [updated] = await db().update(messages).set({ content: step.text })
        .where(and(eq(messages.chatId, chatId), eq(messages.id, prior.id))).returning();
      if (!updated) throw new Error("No edited reply");
      repair = await repairChatContinuityAfterEdit({
        chatId, operation: "edit", sink, message: { ...updated, previousContent: prior.content },
        memory: { memoryGroupId, characterId, characterName: character.name, playerName: "Alex" },
      });
    } else {
      if (op === "fail") hooks.failNext();
      const result = await submitChatMessage({
        chatId, memoryGroupId, character, roster, model, sink,
        kind: op === "send" ? "send" : "regenerate", content: input,
      });
      if (!result.ok) throw new Error("Exchange rejected: " + result.code);
      for await (const text of result.stream) {
        visible += text;
        hooks.delta(text);
      }
    }
    hooks.ready();
    const reply = await lastReply(chatId);
    const records = await snapshot(seat);
    await hooks.end({
      accepted: op === "delay" ? "" : reply?.content ?? "",
      reply, repair, records, initialPatch: seat.patch, diagnostics: sink.items.map(d => d.code),
      ...(op === "delay" ? { displacedBy: CHARACTER_CHAT_HISTORY_TURNS, unembeddedFiller: true, clearedQueries: true } : {}),
    });
    if (!reply || (op === "send" && prior?.id === reply.id) ||
        ((op === "send" || op === "regenerate") && (!visible.trim() || visible !== reply.content))) {
      throw new Error("Visible reply was not confirmed in storage");
    }
    confirmed = op === "send" ? { id: reply.id, content: visible } : undefined;
    if (op === "fail" && (visible || !records.chat?.failure)) throw new Error("Failure probe did not reach expected failure handling");
  }
}
