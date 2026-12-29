import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { randomInt } from "node:crypto";
import { diagnosticRoutes } from "../sandbox/broker.mjs";
import { scene as benchmark, choices, models } from "./benchmark.mjs";
import { chooseLine, verifyTurn } from "./benchmark-run.mjs";
import { scenes } from "./scenes.mjs";
import { instrument, knownProbe, report, verifyPair } from "./capture.mjs";
import { postgresVersion, requireSandbox, withDatabase } from "./disposable.mjs";

const env = process.env;
const id = env.PROBE_SCENE ?? "tea";
const comparing = id === benchmark.id;
const selected = comparing ? [benchmark] : scenes.filter(s => s.id === id || s.variant?.axis === id);
if (!selected.length || selected.some(s => s.variant) && selected.length !== 2) {
  throw Error("Choose one fixed scene or a complete matched axis");
}
const sends = selected.reduce((n,s) => n + s.steps.filter(step => step.input || step.branch).length, 0);
const known = id === "tea" && env.PROBE_KNOWN === "yes";
const plan = {
  scenes: selected.map(s => s.id), arms: comparing ? ["vesper"] : ["control","vesper"], additionalKnownRequest: known,
  ...(comparing ? { models, perModel: true, benchmark, choices } : {}),
  narrator: sends * (comparing ? 1 : 2) + (id === "object" ? 2 : 0) + Number(known),
  usualAgents: sends * 4, usualEmbeddings: [sends, sends * 3],
  note: "Ordinary solo estimate. Extra calls possible for repair, retakes, ensembles or retries.",
};
if (process.argv.length === 2 || process.argv.slice(2).join(" ") === "--dry-run") {
  console.log(JSON.stringify({ dryRun: true, liveApproved: false, available: [...scenes, benchmark].map(s => s.id), postgres: postgresVersion() ?? null, plan }, null, 2));
} else if (process.argv.length === 3 && process.argv[2] === "--live") {
  await live();
} else {
  throw Error("Expected --dry-run or --live");
}

async function live() {
  requireSandbox();
  if (comparing && !models.includes(env.PROBE_MODEL)) throw Error("Unknown benchmark narrator");
  if (env.VESPER_EVAL_DIAGNOSTIC_REVISION !== env.PROBE_REVISION ||
      env.VESPER_EVAL_BROKER_ORIGINS !== "chat-diagnostic=https://openrouter.ai" ||
      env.VESPER_EVAL_BROKER_SOCKET !== "/run/vesper-eval-broker/broker.sock" ||
      env.OPENROUTER_API_KEY !== "vesper-eval-brokered" || env.AI_FAKE ||
      !env.PROBE_OUT || !env.PROBE_SCENE || !/^[0-9a-f]{40}$/.test(env.PROBE_REVISION ?? "") ||
      !/^[1-9]\d{0,2}$/.test(env.PROBE_REQUESTS ?? "") || !["yes","no"].includes(env.PROBE_KNOWN) ||
      env.PROBE_KNOWN === "yes" && !known) throw Error("Missing trusted launch or explicit plan");
  const out = join(env.PROBE_OUT, "comparison");
  let active;
  const rows = [];
  const capture = instrument(env, globalThis.fetch, row => {
    const step = selected.find(scene => scene.id === active.id).steps[row.index];
    const trace = { ...active, operation: step.op ?? "send", ...row };
    rows.push(trace);
    appendFileSync(join(out,"trace.jsonl"), JSON.stringify(trace) + "\n", { mode: 0o600 });
  });
  mkdirSync(out, { mode: 0o700 });
  const save = (file, data) => writeFileSync(join(out,file), JSON.stringify(data,null,2), { flag: "wx", mode: 0o600 });
  save("plan.json", { plan, routes: diagnosticRoutes(env), revision: env.PROBE_REVISION, model: env.PROBE_MODEL,
    reservationsMicro: [env.PROBE_NARRATOR_MICRO, env.PROBE_AGENT_MICRO, env.PROBE_EMBED_MICRO].map(Number),
    maxRequests: Number(env.PROBE_REQUESTS), capMicro: Number(env.PROBE_CAP_MICRO), cases: selected });
  if (comparing) {
    const end = capture.hooks.end;
    capture.hooks.end = async evidence => {
      await end(evidence);
      verifyTurn(rows, env.PROBE_MODEL);
    };
    capture.hooks.choose = prior => chooseLine(env.PROBE_OUT, prior);
  }
  globalThis.fetch = capture.wrapped;
  let complete = false;
  try {
    await withDatabase(async () => {
      const adapter = await import("./chat.ts");
      const runScene = adapter.runScene ?? adapter.default?.runScene;
      if (!runScene) throw Error("Missing Chat adapter");
      for (const scene of selected) {
        const arms = randomInt(2) ? plan.arms : [...plan.arms].reverse();
        for (const arm of arms) {
          active = { id: scene.id, arm };
          await runScene(scene, arm, env.PROBE_MODEL, capture.hooks);
        }
        if (comparing) {
          if (rows.length !== scene.steps.length) throw Error("Incomplete benchmark");
          continue;
        }
        verifyPair(scene, rows.filter(r => r.id === scene.id));
        if (known) {
          active = { id: scene.id, arm: "known" };
          const delayed = rows.find(r => r.arm === "vesper" && r.index === scene.steps.length - 1);
          await knownProbe(capture, scene, delayed.calls.find(c => c.kind === "narrator").body);
        }
      }
    });
    complete = true;
  } finally {
    await capture.hooks.flushIncomplete();
    const { blind, key, ...summary } = report(rows, complete);
    save("review.json", blind);
    save("analysis.json", { complete, key, ...summary });
  }
}
