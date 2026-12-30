// Optional manual transcription for the initial qualitative smoke pair.
// This deliberately has no app, provider, database, or sandbox connection.
import { randomInt } from "node:crypto";
import { lstatSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { createInterface } from "node:readline";
import { Writable } from "node:stream";
import { fileURLToPath, pathToFileURL } from "node:url";

const source = "Unverified manual transcription. Cannot verify accepted replies, arm configuration, privacy, spend, model, state or timing. Do not infer a recall effect.";
const arms = ["vesper", "recall-off"];
const minTurns = 3;
const maxTurns = 6;
class Stop extends Error {}

export async function adaptiveGuide(lines, tell, save) {
  const read = async () => {
    const line = await lines.next();
    if (line.done || line.value.trim() === "/abort") throw new Stop("Stopped by operator or end of input. Keep partial transcript for review.");
    return line.value;
  };
  const block = async first => {
    const parts = first === undefined ? [] : [first];
    for (;;) {
      const line = await read();
      if (line.trim() === "/end") break;
      parts.push(line);
    }
    const value = parts.join("\n");
    if (!value.trim()) throw new Stop("Missing player text or reply.");
    return value;
  };
  const order = [...arms];
  if (randomInt(2)) order.reverse();
  const runs = [];
  const checkpoint = () => save("transcript.json", { source, complete: false, armOrder: order, runs });
  checkpoint();

  tell(source);
  tell("This companion sends nothing and does not enable either arm. Read adaptive-player.md first.");
  tell("Proceed with actual play only after separate approval and verified arm activation. If no eligible test path exists, abort.");
  tell("Operator only: keep the arm labels private from the player/reviewer. No retries or edits. /abort stops, preserving completed turns.");

  for (const arm of order) {
    tell(`\nArm ${runs.length + 1}/2: ${arm}. Verify the intended configuration independently; use a separate synthetic chat and memory group. Enter the new chat ID without URL.`);
    const chatId = (await read()).trim();
    if (!/^[a-z][a-z0-9]{23}$/.test(chatId) || runs.some(r => r.chatId === chatId)) {
      throw new Stop("Missing, malformed or repeated synthetic chat ID.");
    }
    const run = { arm, chatId, complete: false, dialogue: [] };
    runs.push(run);
    checkpoint();
    tell("Use the natural player objectives from adaptive-player.md; do not copy scripted sentences or instruct the narrator about the experiment.");
    while (run.dialogue.length < maxTurns) {
      tell(`Turn ${run.dialogue.length + 1}/${maxTurns}. Paste the exact player text actually sent, then /end on its own line. After 3 completed exchanges /finish can finish this arm. /abort if the scene failed.`);
      const first = await read();
      if (first.trim() === "/finish") {
        if (run.dialogue.length < minTurns) throw new Stop("Too few exchanges to complete this arm; mark the smoke test incomplete.");
        break;
      }
      if (first.trim() === "/end") throw new Stop("Missing player text.");
      const player = await block(first);
      // Preserve a send with no accepted reply if play stops/fails before saving
      // the next block. Do not treat a pending turn as an accepted exchange.
      run.pendingPlayer = player;
      checkpoint();
      tell("Paste the complete accepted visible reply after settlement, then /end. Abort instead if there was no accepted reply, a retry, edit, or retake.");
      const reply = await block();
      run.dialogue.push({ player, reply });
      delete run.pendingPlayer;
      checkpoint();
    }
    run.complete = true;
    checkpoint();
  }
  const shuffled = [...runs];
  if (randomInt(2)) shuffled.reverse();
  const key = {};
  const blind = shuffled.map(({ arm, dialogue }, i) => {
    const ref = String.fromCharCode(65 + i);
    key[ref] = arm;
    return {
      ref,
      dialogue,
      scorecard: {
        playerNaturalness: null, npcNaturalness: null, distinctiveVoice: null, playerAgency: null, initiative: null,
        initialPreference: null, correction: null, eventOutcome: null,
        delayedRecall: "untested", firstAwkwardTurn: null, evidenceByTurn: [], brianFeedback: null,
      },
    };
  });
  save("key.json", { source, key });
  save("review.json", { source, blind, next: "Stop for human review before any longer run. This is qualitative transcript evidence only." });
  save("transcript.json", { source, complete: true, armOrder: order, runs });
  tell("Transcription complete. Stop. Share review.json without key or configuration details; get Brian's feedback before longer play.");
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const root = fileURLToPath(new URL("../../../eval-images", import.meta.url));
  mkdirSync(root, { recursive: true, mode: 0o700 });
  if (!lstatSync(root).isDirectory()) throw Error("Expected a local eval-images directory.");
  const out = mkdtempSync(join(root, "chat-adaptive-smoke-"));
  console.log(`Private records under eval-images/${basename(out)}`);
  const input = createInterface({
    input: process.stdin, terminal: !!process.stdin.isTTY, historySize: 0, crlfDelay: Infinity,
    output: new Writable({ write(_chunk, _encoding, done) { done(); } }),
  });
  try {
    await adaptiveGuide(input[Symbol.asyncIterator](), console.log, (name, value) => {
      writeFileSync(join(out, name), JSON.stringify(value, null, 2) + "\n", { mode: 0o600 });
    });
  } catch (error) {
    console.error(error instanceof Stop ? error.message : "Could not complete transcription.");
    process.exitCode = 1;
  } finally {
    input.close();
  }
}
