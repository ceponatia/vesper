import { createHash } from "node:crypto";
import { readFileSync, readdirSync } from "node:fs";
import { expect, it } from "vitest";
import { z } from "zod";
import {
  contextActions, contextActionSchema, contextObservationSchema,
} from "@vesper/simulation-core/contracts/activities";
import { readActivityEvidence, requestedActivity } from "@/contracts/turns/chat-activity-evidence";
import { projectContextualInput } from "@/contracts/turns/chat-contextual-reader";
import { advanceConversation, emptyConversation, prepareConversation } from "@/contracts/turns/chat-conversation";

const directory = new URL("../activity-fixtures/d530/", import.meta.url);
const read = (name: string) => readFileSync(new URL(name, directory), "utf8");
const digest = (text: string) => createHash("sha256").update(text).digest("hex");
const source = (id: string, content: string) => ({ id, version: digest(content) });

it("checks every frozen D-530 artifact, including the protocol and reader prompt", () => {
  const files = readdirSync(directory).filter(name => name !== "SHA256SUMS").sort();
  const manifest = read("SHA256SUMS");
  expect(digest(manifest)).toBe("eff4212d29d631c793b5e0030e9ab79fe4bdf15530086959155a1e09fe6ee8a3");
  expect(files).toEqual(expect.arrayContaining(["README.md", "prompt.txt"]));
  expect(manifest.trimEnd().split("\n").sort()).toEqual(files.map(name => `${digest(read(name))}  ${name}`).sort());
});

const key = z.string().regex(/^p\d{2}$/u);
const half = z.strictObject({
  history: z.array(z.string().regex(/^(?:npc|player): .+$/u)).min(1),
  pending: z.array(z.strictObject({
    id: z.string().min(1),
    action: contextActionSchema,
    phase: z.enum(["offered", "accepted", "conditional", "started", "completed"]),
    condition: z.literal("after-dinner").optional(),
  })),
});
const dialogues = z.array(z.strictObject({
  id: key, final: z.string().min(1), a: half, b: half,
})).length(32);
const label = z.tuple([
  z.string().regex(/^p\d{2}[ab]$/u), z.enum(["positive", "negative", "ambiguous"]),
  contextObservationSchema.shape.kind, z.enum(["player", "npc", "other", "-"]),
  contextObservationSchema.shape.channel, contextActionSchema.or(z.literal("-")),
  z.string().min(1), z.enum(["after-dinner", "-"]), z.enum(["yes", "no", "-"]),
]);

// Verify the inputs and annotation joins only. No reader, model or resolver
// participates here. Linguistic labels are not evidence of legal gameplay.
it("projects all paired inputs and binds each annotation to its own half", () => {
  const pairs = dialogues.parse(JSON.parse(read("dialogues.json")));
  const ids = new Set(pairs.map(pair => pair.id));
  expect(ids.size).toBe(32);
  const critical = z.array(z.strictObject({ id: key, risk: z.string().min(1) })).length(29)
    .parse(JSON.parse(read("critical.json")));
  expect(new Set(critical.map(item => item.id)).size).toBe(critical.length);
  for (const item of critical) expect(ids.has(item.id), item.id).toBe(true);

  const labels = read("labels.tsv").trimEnd().split("\n").map(line => label.parse(line.split("\t")));
  expect(labels).toHaveLength(64);
  expect(labels.filter(row => row[1] === "positive")).toHaveLength(46);
  expect(labels.filter(row => row[1] === "negative")).toHaveLength(13);
  expect(labels.filter(row => row[2] === "withdrawal")).toHaveLength(13);
  const payloads: string[] = [];
  let index = 0;
  for (const pair of pairs) {
    const inputs = (["a", "b"] as const).map(side => {
      const id = pair.id + side;
      const { history, pending } = pair[side];
      const packet = projectContextualInput({
        source: source(id, pair.final), content: pair.final, player: "player", npc: "npc",
        history: history.map((line, i) => {
          const split = line.indexOf(": ");
          const content = line.slice(split + 2);
          return { source: source(`${id}-${i}`, content), speaker: line.slice(0, split), content };
        }),
        pending, objects: contextActions.map(action => ({ id: action, action })),
      });
      if (!packet) throw new Error(`Invalid context for ${id}`);
      expect(packet.content, id).toBe(pair.final);
      expect(packet.pending, id).toEqual(pending);
      // Canonical digest order is current then contextual for each half,
      // independent of which arm goes first on the wire.
      const current = { final: packet.content };
      const contextual = {
        ...current, history: packet.history.map(line => `${line.speaker}: ${line.content}`), pending: packet.pending,
      };
      payloads.push(JSON.stringify(current), JSON.stringify(contextual));
      const row = labels[index++];
      if (!row || row[0] !== id) throw new Error(`Missing or displaced annotation for ${id}`);
      const [, , , , , action, referent] = row;
      if (referent !== "-") {
        expect(packet.pending, id).toContainEqual(expect.objectContaining({ id: referent, action }));
      }
      return contextual;
    });
    expect(inputs[0], pair.id).not.toEqual(inputs[1]);
  }
  expect(payloads).toHaveLength(128);
  console.info("D530_PAYLOAD_SHA256", digest(payloads.join("\n") + "\n"));
});

function continuity(history: string[], final: string) {
  const solo = {
    playerName: "River", npcName: "Kai", presence: "present", storyteller: false, moved: false, otherSpeakersPossible: false,
  } as const;
  // The opening may have no player line. Join adjacent NPC fragments of
  // the same reply and never invent a reply for a trailing player action.
  let turn = prepareConversation(emptyConversation(), { ...solo, playerContent: "" });
  const reply: string[] = [];
  for (const line of [...history, `player: ${final}`]) {
    if (line.startsWith("npc: ")) {
      reply.push(line.slice("npc: ".length));
      continue;
    }
    const state = reply.length
      ? advanceConversation(turn, reply.join("\n"), solo.npcName, solo.playerName, solo.presence)
      : turn.state;
    reply.length = 0;
    turn = prepareConversation(state, { ...solo, playerContent: line.slice("player: ".length) });
  }
  return turn;
}

it("measures the existing rules and conversation baseline without granting neutral actions", () => {
  const pairs = dialogues.parse(JSON.parse(read("dialogues.json")));
  const rows = pairs.flatMap(pair => {
    const both = (["a", "b"] as const).map(side => {
      const id = pair.id + side;
      const evidence = readActivityEvidence({
        content: pair.final, source: source(id, pair.final), speaker: "player", listener: "npc",
      });
      expect(evidence.degraded, id).toBeUndefined();
      expect(requestedActivity(evidence), id).toBeUndefined();
      const { priorQuestion, signal } = continuity(pair[side].history, pair.final);
      return { id, signals: [...evidence.signals], priorQuestion, signal };
    });
    expect(both[0]?.signals, pair.id).toEqual(both[1]?.signals);
    return both;
  });
  expect(rows).toHaveLength(64);
  const counts = (values: string[]) => {
    const result: Record<string, number> = {};
    for (const value of values) result[value] = (result[value] ?? 0) + 1;
    return result;
  };
  // Neither legacy surface emits the neutral semantic tuple. Keep raw
  // signals separate from the count of unrepresentable interpretations.
  console.info("D530_BASELINE", JSON.stringify({
    unsupportedTuples: rows.length, noSignals: rows.filter(row => !row.signals.length).length,
    priorQuestions: rows.filter(row => row.priorQuestion !== null).length,
    activity: counts(rows.flatMap(row => row.signals)), conversation: counts(rows.map(row => row.signal)), rows,
  }));
});
