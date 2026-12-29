// Read completed, sanitized sandbox outputs only. Keep the model key private.
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { isDeepStrictEqual as same } from "node:util";
import { blindReview, choices, scene } from "./benchmark.mjs";
import { verifyTurn } from "./benchmark-run.mjs";
import { report } from "./capture.mjs";

export function compare(inputs) {
  const first = inputs[0];
  const chats = new Set();
  const groups = new Set();
  const runs = inputs.map(({ manifest, plan, analysis, rows }) => {
    const { model, revision, routes } = plan;
    const { target, launcher, broker } = manifest;
    if (!analysis.complete || !manifest.sandboxStarted || manifest.exitCode !== 0 ||
        !target.registeredWorktree || target.dirtyEntries !== 0 || launcher.modified !== false ||
        !/^[a-f0-9]{40}$/.test(revision) || revision !== target.commit || revision !== first.plan.revision ||
        !launcher.commit || launcher.commit !== first.manifest.launcher.commit ||
        !same(manifest.providers, ["chat-diagnostic"]) || manifest.outputRemoved.length ||
        !same(plan.cases, [scene]) || !same(plan.plan.choices, choices) ||
        !same(routes.slice(1), first.plan.routes.slice(1)) ||
        rows.length !== scene.steps.length || routes[0].pin.model !== model) {
      throw Error("Incomplete or mismatched benchmark evidence");
    }
    const chat = rows[0].evidence.reply.chatId;
    const group = rows[0].evidence.records?.participants?.[0]?.memoryGroupId;
    if (chats.has(chat) || groups.has(group)) throw Error("Reused conversation or memory group");
    groups.add(group);
    chats.add(chat);
    rows.forEach((r, i) => {
      verifyTurn(rows.slice(0, i + 1), model);
      if (r.calls.some(c => !routes.some(t => t.role === c.kind && same(t.pin, c.pin)))) {
        throw Error("Unmatched route in trace");
      }
    });
    const { timeline, totals, calls, evidenceStatus } = report(rows, true);
    if (calls !== broker.forwarded || broker.upstreamErrors !== 0 ||
        Object.values(broker.refused).some(n => n !== 0) || calls > plan.maxRequests ||
        manifest.maxRequests !== plan.maxRequests || totals.reservedMicro.missing ||
        totals.reservedMicro.reported > plan.capMicro) throw Error("Check broker counts and reservations");
    const branch = Object.keys(choices).find(k => choices[k] === rows[2].input);
    return {
      model, branch, route: routes[0].pin, calls, timeline, totals, evidenceStatus,
      dialogue: rows.map(r => ({ player: r.input, reply: r.visible })),
    };
  });
  const { blind, key } = blindReview(runs);
  return {
    blind, analysis: {
      revision: first.plan.revision, key, branchVariation: new Set(runs.map(r => r.branch)).size > 1,
      runs: runs.map(({ dialogue, ...run }) => run),
    },
  };
}

function readRun(dir) {
  const read = name => readFileSync(join(dir, name), "utf8");
  return {
    manifest: JSON.parse(read("sandbox-run.json")),
    plan: JSON.parse(read("comparison/plan.json")),
    analysis: JSON.parse(read("comparison/analysis.json")),
    rows: read("comparison/trace.jsonl").trim().split("\n").map(line => JSON.parse(line)),
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const dirs = process.argv.slice(2);
  if (dirs.length !== 4) throw Error("Supply four finished sandbox output directories");
  const { blind, analysis } = compare(dirs.map(readRun));
  const root = fileURLToPath(new URL("../../../eval-images", import.meta.url));
  mkdirSync(root, { recursive: true, mode: 0o700 });
  const out = mkdtempSync(join(root, "chat-comparison-"));
  for (const [name, data] of Object.entries({ review: blind, analysis })) {
    writeFileSync(join(out, name + ".json"), JSON.stringify(data, null, 2), { flag: "wx", mode: 0o600 });
  }
  console.log("Give blind reviewers only", join(out, "review.json"));
}
