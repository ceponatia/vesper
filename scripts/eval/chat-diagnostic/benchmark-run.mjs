import { randomBytes } from "node:crypto";
import { readdirSync } from "node:fs";
import { setTimeout as wait } from "node:timers/promises";
import { choices, instruction, models, scene } from "./benchmark.mjs";

// The sandbox has no stdin. Only a fresh directory at the output root
// can select a line. Never read text supplied by the operator or execute a reply.
export async function chooseLine(out, prior, print = console.log, timeoutMs = 300_000) {
  if (!prior?.id || !prior.content?.trim()) throw Error("Missing prior reply");
  const prefix = "pick-" + randomBytes(12).toString("hex") + "-";
  const options = [...Object.keys(choices), "abort"];
  // Strip terminal controls, including bidi overrides, from untrusted dialogue.
  const reply = prior.content.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, " ");
  print(JSON.stringify({ reply, choices, prefix, options, timeoutMs }));
  const deadline = performance.now() + timeoutMs;
  while (performance.now() < deadline) {
    const picks = readdirSync(out, { withFileTypes: true }).filter(entry => entry.name.startsWith("pick-"));
    if (picks.length) {
      const [item] = picks;
      const key = options.find(option => item.name === prefix + option);
      if (picks.length !== 1 || !item.isDirectory() || !key || key === "abort") {
        throw Error("Aborted or invalid benchmark choice");
      }
      return choices[key];
    }
    await wait(250);
  }
  throw Error("Benchmark choice timed out");
}

function text(message) {
  return typeof message?.content === "string" ? message.content :
    message?.content?.map(part => part.text).join("") ?? "";
}

// Verify the committed turn and its actual wire history before spending on
// another step. The game can have different prompt policies for each model.
export function verifyTurn(rows, model) {
  const row = rows.at(-1);
  const i = rows.length - 1;
  const step = scene.steps[i];
  const reply = row?.evidence?.reply;
  const run = reply?.meta?.narratorRun;
  if (!models.includes(model) || !step || row.index !== i || row.arm !== "vesper" || row.id !== scene.id ||
      row.operation !== "send" || !(step.branch ? Object.values(choices).includes(row.input) : step.input === row.input) ||
      !reply?.id || !reply.chatId || !reply.meta?.traceId || reply.meta.stopped ||
      run?.modelId !== model || run.finishReason !== "stop" || run.lane !== "legacy_chat" || run.promptSource !== "production" ||
      !row.visible?.trim() || row.visible !== row.evidence.accepted || reply.content !== row.visible ||
      rows.slice(0, i).some(r => r.evidence.reply.chatId !== reply.chatId || r.evidence.reply.id === reply.id)) {
    throw Error("Unconfirmed benchmark turn");
  }
  const records = row.evidence.records;
  const participant = records?.participants?.[0];
  const original = rows[0].evidence.records?.participants?.[0];
  if (records?.participants?.length !== 1 || !participant.characterId || !participant.memoryGroupId ||
      participant.characterId !== original?.characterId || participant.memoryGroupId !== original?.memoryGroupId ||
      !records.states?.some(s => s.chatId === reply.chatId && s.characterId === participant.characterId)) {
    throw Error("Missing or inconsistent Character Chat state");
  }
  const narrators = row.calls.filter(c => c.kind === "narrator");
  const wire = narrators[0]?.body;
  if (narrators.length !== 1 || narrators[0].finish !== "stop" || wire?.model !== model || wire.stream !== true ||
      row.calls.some(c => c.error || !c.provider || c.provider !== c.pin?.provider || c.identityConflict ||
        !c.reportedModel || c.reportedModel !== c.pin?.revision || c.body.model !== c.pin.model)) {
    throw Error("Failed or unmatched benchmark request");
  }
  const system = wire.messages.filter(m => m.role === "system").map(text).join("\n");
  if (!system.includes(scene.sheet) || !system.includes(instruction)) {
    throw Error("Missing character or premise in actual system prompt");
  }
  const history = wire.messages.filter(m => m.role !== "system");
  if (history.length !== i * 2 + 1 || rows.some((r, n) =>
    history[n*2]?.role !== "user" || !text(history[n*2]).includes(r.input) ||
    (n < i && (history[n*2+1]?.role !== "assistant" || text(history[n*2+1]) !== r.visible)))) {
    throw Error("Missing input or divergent accepted history");
  }
}
