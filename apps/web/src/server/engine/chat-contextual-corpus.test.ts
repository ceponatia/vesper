import { createHash } from "node:crypto";
import { readFileSync, readdirSync } from "node:fs";
import { expect, it } from "vitest";
import { z } from "zod";
import {
  contextActions, contextActionSchema, contextObservationSchema,
} from "@vesper/simulation-core/contracts/activities";
import { projectContextualInput } from "@/contracts/turns/chat-contextual-reader";

const directory = new URL("./activity-fixtures/d530/", import.meta.url);
const read = (name: string) => readFileSync(new URL(name, directory), "utf8");
const digest = (text: string) => createHash("sha256").update(text).digest("hex");
const source = (id: string, content: string) => ({ id, version: digest(content) });

it("checks every frozen D-530 artifact, including the protocol and reader prompt", () => {
  const files = readdirSync(directory).filter(name => name !== "SHA256SUMS").sort();
  const manifest = read("SHA256SUMS");
  expect(digest(manifest)).toBe("d9dc20cf07550e65794be7cfa36c00f5e310a1c6d15757ce35706457c23eda19");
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
      const row = labels[index++];
      if (!row || row[0] !== id) throw new Error(`Missing or displaced annotation for ${id}`);
      const [, , , , , action, referent] = row;
      if (referent !== "-") {
        expect(packet.pending, id).toContainEqual(expect.objectContaining({ id: referent, action }));
      }
      return { history: packet.history.map(({ speaker, content }) => [speaker, content]), pending: packet.pending };
    });
    expect(inputs[0], pair.id).not.toEqual(inputs[1]);
  }
});
