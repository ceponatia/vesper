// The live runner imports this after sandbox and budget checks. CI exercises
// the same Vesper loop with its own database and the built-in fake provider.
import { setTimeout as wait } from "node:timers/promises";
import { hostname } from "node:os";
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
  adaptiveMaxTurns?: number;
  variant?: { axis: "confidence" | "mood" | "regard" | "preference"; value: number | string };
}
interface Hooks {
  choose?(prior: { id: string; content: string }): Promise<string>;
  next?(prior?: { id: string; content: string }): Promise<{ kind: "send"; text: string } | { kind: "finish" }>;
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

// D-535: keep the exact Character Chat path but withhold previously stored
// facts/episodes from its recall scope. Move the synthetic rows to an unseated
// archive group; nothing is deleted. The normal writer and continuity agents
// still run. Not a production memory setting or a full memory-cost ablation.
async function maskStoredRecall(seat: Seat, archiveGroup: string) {
  const { chatId, ownerId, memoryGroupId, roster } = seat;
  if (process.env.VESPER_EVAL_SANDBOX !== "1" || hostname() !== "vesper-eval" ||
      !/^postgresql:\/\/sandbox@%2Ftmp%2Fvesper-chat-[a-zA-Z0-9]{6}\/postgres$/.test(process.env.DATABASE_URL ?? "") ||
      roster.length !== 1 || memoryGroupId === archiveGroup) {
    throw new Error("Recall ablation requires a fresh disposable solo chat");
  }
  return db().transaction(async tx => {
    const owners = await tx.select({ id: characterChats.id }).from(characterChats)
      .where(and(eq(characterChats.id, chatId), eq(characterChats.ownerId, ownerId)));
    const seats = await tx.select().from(chatParticipants)
      .where(inArray(chatParticipants.memoryGroupId, [memoryGroupId, archiveGroup]));
    const [participant] = seats;
    if (owners.length !== 1 || seats.length !== 1 || !participant || participant.chatId !== chatId ||
        participant.characterId !== roster[0]?.characterId || participant.memoryGroupId !== memoryGroupId) {
      throw new Error("Recall ablation scope is not isolated");
    }
    const sources = new Set((await tx.select({ id: messages.id }).from(messages)
      .where(eq(messages.chatId, chatId))).map(row => row.id));
    const priorFacts = await tx.select({ id: facts.id, source: facts.sourceMessageId }).from(facts)
      .where(eq(facts.chatMemoryGroupId, memoryGroupId));
    const priorEpisodes = await tx.select({ id: episodes.id, source: episodes.sourceMessageId }).from(episodes)
      .where(eq(episodes.chatMemoryGroupId, memoryGroupId));
    if ([...priorFacts, ...priorEpisodes].some(row => !row.source || !sources.has(row.source))) {
      throw new Error("Refusing to mask records outside synthetic transcript");
    }
    const movedFacts = await tx.update(facts).set({ chatMemoryGroupId: archiveGroup })
      .where(eq(facts.chatMemoryGroupId, memoryGroupId)).returning({ id: facts.id });
    const movedEpisodes = await tx.update(episodes).set({ chatMemoryGroupId: archiveGroup })
      .where(eq(episodes.chatMemoryGroupId, memoryGroupId)).returning({ id: episodes.id });
    if (movedFacts.length !== priorFacts.length || movedEpisodes.length !== priorEpisodes.length ||
        (await tx.select({ id: facts.id }).from(facts).where(eq(facts.chatMemoryGroupId, memoryGroupId))).length ||
        (await tx.select({ id: episodes.id }).from(episodes).where(eq(episodes.chatMemoryGroupId, memoryGroupId))).length) {
      throw new Error("Recall scope did not become empty");
    }
    return { group: memoryGroupId, archiveGroup, facts: movedFacts.map(r => r.id), episodes: movedEpisodes.map(r => r.id), emptyBeforeTurn: true };
  });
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
    subject: facts.subjectName, subjectId: facts.subjectId, subjectKind: facts.subjectKind,
    kind: facts.kind, verb: facts.verb, channel: facts.channel, text: facts.text, status: facts.status,
    pinned: facts.pinned, origin: facts.origin, canon: facts.canon, sourceTurn: facts.sourceTurnId,
    supersededBy: facts.supersededById, supersededAt: facts.supersededAt,
    createdAt: facts.createdAt, confidence: facts.confidence, embedder: facts.embedder,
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
  // Exact source dialogue with message IDs. A source ID is a provenance link,
  // not an adjudication that the exchange actually supports the extracted fact.
  const transcript = await db().select({
    id: messages.id, chatId: messages.chatId, role: messages.role, content: messages.content,
    speaker: messages.speakerCharacterId, createdAt: messages.createdAt,
    traceId: sql<string | null>`${messages.meta}->>'traceId'`,
  }).from(messages).where(eq(messages.chatId, chatId)).orderBy(messages.createdAt, messages.id);
  return {
    chat, scenario, states, storedFacts, storedEpisodes, agentRuns, retrieval, transcript,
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

export async function runScene(scene: Scene, arm: "control" | "vesper" | "recall-off", model: string, hooks: Hooks) {
  if ((arm !== "control" && arm !== "vesper" && arm !== "recall-off") || process.env.VESPER_EVAL_SANDBOX !== "1" ||
      !/^postgresql:\/\/sandbox@%2Ftmp%2Fvesper-chat-[a-zA-Z0-9]{6}\/postgres$/.test(process.env.DATABASE_URL ?? "") ||
      isDemoMode() || !model || narrativeModelProvider(model) !== "openrouter" || chatNarrativeModelId(model) !== model) {
    throw new Error("Expected disposable database and exact live narrator");
  }
  if (arm === "recall-off" && (!["tea", "mimo-adaptive"].includes(scene.id) || model !== "xiaomi/mimo-v2.6-pro")) {
    throw new Error("Only the synthetic MiMo recall comparison designs are supported");
  }
  if (scene.adaptiveMaxTurns !== undefined &&
      (arm === "control" || scene.id !== "mimo-adaptive" || scene.adaptiveMaxTurns !== 6 || scene.steps.length || model !== "xiaomi/mimo-v2.6-pro")) {
    throw new Error("Unknown adaptive pilot scope");
  }
  if (arm === "control") return runControl(scene, model, hooks);
  return playVesper(scene, model, hooks, await seed(scene), arm === "recall-off" ? newId() : undefined);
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

async function playVesper(scene: Scene, model: string, hooks: Hooks, seat: Seat, archiveGroup?: string) {
  const { chatId, characterId, memoryGroupId, profile, roster } = seat;
  let confirmed: { id: string; content: string } | undefined;
  const character = { id: characterId, name: "Morgan", profile };
  for (let index = 0; index < (scene.adaptiveMaxTurns ?? scene.steps.length); index++) {
    const sink = new DiagnosticCollector();
    const prior = await lastReply(chatId);
    let step = scene.steps[index];
    if (scene.adaptiveMaxTurns !== undefined) {
      if (!hooks.next || (index === 0 ? prior !== undefined : !prior || !confirmed ||
          prior.id !== confirmed.id || prior.content !== confirmed.content)) {
        throw new Error("Adaptive input requires the last confirmed accepted reply");
      }
      const decision = await hooks.next(confirmed);
      if (decision.kind === "finish") {
        if (!index) throw new Error("Adaptive pilot has no accepted turns");
        break;
      }
      if (!decision.text.trim() || Buffer.byteLength(decision.text) > 1000) throw new Error("Invalid adaptive player input");
      step = { input: decision.text };
    }
    if (!step) throw new Error("Missing Chat step");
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
    // Before starting the measured turn, move only prior memory rows off the
    // synthetic participant's search scope. No recap, settings or state edit.
    const recallMask = archiveGroup ? await maskStoredRecall(seat, archiveGroup) : undefined;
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
      ...(recallMask ? { recallMask } : {}),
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
