// Optional manual transcription companion. This program has no network or app access.
import { randomInt } from "node:crypto";
import { lstatSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { createInterface } from "node:readline";
import { Writable } from "node:stream";
import { fileURLToPath, pathToFileURL } from "node:url";
import { blindReview, choices, instruction, models, scene } from "./benchmark.mjs";

const source = "Unverified manual transcription. No model, state, usage or timing verification.";
class Stop extends Error {}

export async function guide(lines, tell, save) {
  const read = async () => {
    const line = await lines.next();
    if (line.done || line.value.trim() === "/abort") throw new Stop("Stopped by operator or end of input.");
    return line.value;
  };
  const order = [...models];
  const runs = [];
  tell(source);
  tell("This guide sends nothing. Using Character Chat may cost money. Proceed only with approved QA scope and budget.");
  tell("Use synthetic chats only. Keep each chat for review. Input is hidden. Enter /abort at any prompt to stop.");
  while (order.length) {
    const [model] = order.splice(randomInt(order.length), 1);
    tell(`\nNarrator ${runs.length + 1}/${models.length} — ${model}`);
    tell("Use a separate Morgan (32, human) with the same settings. Select this narrator and verify it saved.");
    tell(`Bio\n${scene.sheet}\nPremise\n${instruction}`);
    tell("Start an empty solo Character Chat with fresh memory, Alex (31, human) as player, and automatic images off.");
    tell("Enter the new synthetic chat ID from /chat/<id> without the URL.");
    const chatId = (await read()).trim();
    if (!/^[a-z][a-z0-9]{23}$/.test(chatId) || runs.some(r => r.chatId === chatId)) {
      throw new Stop("Missing, malformed or repeated chat ID.");
    }
    const run = { model, chatId, dialogue: [] };
    runs.push(run);
    const checkpoint = () => save("transcript.json", { source, complete: false, runs });
    checkpoint();
    for (const [index, step] of scene.steps.entries()) {
      if (step.branch) {
        tell("Based on the accepted reply, enter one key. Abort if the scene no longer fits.");
        for (const [key, line] of Object.entries(choices)) tell(`${key} — ${line}`);
        run.branch = (await read()).trim();
        if (!Object.hasOwn(choices, run.branch)) throw new Stop("Unknown branch.");
      }
      const player = step.branch ? choices[run.branch] : step.input;
      tell(`\nSend turn ${index + 1} once\n${player}`);
      tell("Paste the complete visible reply, then enter /end on its own line. Abort on failure or a retake.");
      const parts = [];
      for (;;) {
        const line = await read();
        if (line.trim() === "/end") break;
        parts.push(line);
      }
      const reply = parts.join("\n");
      if (!reply.trim()) throw new Stop("Empty reply.");
      run.dialogue.push({ player, reply });
      checkpoint();
    }
  }
  const { blind, key } = blindReview(runs);
  save("key.json", { source, key });
  save("review.json", { source, blind });
  save("transcript.json", { source, complete: true, runs });
  tell("Transcription complete. Share only review.json for blind scoring.");
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const root = fileURLToPath(new URL("../../../eval-images", import.meta.url));
  mkdirSync(root, { recursive: true, mode: 0o700 });
  if (!lstatSync(root).isDirectory()) throw Error("Expected a local eval-images directory.");
  const out = mkdtempSync(join(root, "chat-guide-"));
  console.log(`Private records under eval-images/${basename(out)}`);
  // Use terminal editing without echo or history, even for pasted control characters.
  const input = createInterface({
    input: process.stdin, terminal: !!process.stdin.isTTY, historySize: 0, crlfDelay: Infinity,
    output: new Writable({ write(_chunk, _encoding, done) { done(); } }),
  });
  try {
    await guide(input[Symbol.asyncIterator](), console.log, (name, value) => {
      writeFileSync(join(out, name), JSON.stringify(value, null, 2) + "\n", { mode: 0o600 });
    });
  } catch (error) {
    console.error(error instanceof Stop ? error.message : "Could not complete transcription.");
    process.exitCode = 1;
  } finally {
    input.close();
  }
}
