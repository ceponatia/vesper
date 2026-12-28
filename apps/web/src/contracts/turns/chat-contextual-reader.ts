import { z } from "zod";
import {
  contextActions, contextActionSchema, contextConditionSchema, contextEvidenceSchema, contextSourceSchema,
  type ContextEvidence, type ContextObservation,
} from "@vesper/simulation-core/contracts/activities";
import { diag, type DiagnosticSink } from "@/contracts/diagnostics";
import { parseMessageSpansWithOffsets } from "@/lib/message-spans";
import { CHAT_QUESTION_TURNS } from "./chat-conversation";

const id = contextSourceSchema.shape.id;
const previous = z.object({ source: contextSourceSchema, speaker: id, content: z.string().max(8192) });
const pending = z.object({
  id, action: contextActionSchema, condition: contextConditionSchema.optional(),
  phase: z.string().max(32).regex(/^[a-z_]+$/u).optional(),
});
const packetSchema = z.object({
  source: contextSourceSchema,
  player: id, npc: id,
  content: z.string().min(1).max(8192),
  history: z.array(previous).default([]),
  present: z.boolean().optional(),
  question: z.string().max(200).nullish(),
  pending: z.array(pending).max(contextActions.length).default([]),
  objects: z.array(z.object({
    id, action: contextActionSchema, holder: id.optional(),
  })).max(contextActions.length).default([]),
  // Only shared disclosures by this player, never personality or hidden plans.
  known: z.array(z.object({
    action: contextActionSchema, positive: z.boolean(),
  })).max(contextActions.length).default([]),
});

export type ContextInput = z.input<typeof packetSchema>;
export type ContextPacket = z.output<typeof packetSchema>;
export type ContextReader = (packet: ContextPacket) => unknown;
type Failure = NonNullable<ContextEvidence["degraded"]>;

/** The host supplies only selected, committed exchanges in chronological
 * order and proven visible propositions. Strip extra fields at every level.
 * Never truncate a list of competing answers to a misleading single choice. */
export function projectContextualInput(input: ContextInput): ContextPacket | undefined {
  if (input.history !== undefined && !Array.isArray(input.history)) return;
  const parsed = packetSchema.safeParse({
    ...input, history: input.history?.slice(-2 * CHAT_QUESTION_TURNS),
  });
  if (!parsed.success) return;
  const packet = parsed.data;
  const { player, npc, objects, pending, known } = packet;
  if (player === npc || objects.some(o => o.id !== o.action ||
      (o.holder !== undefined && o.holder !== player && o.holder !== npc)) ||
      new Set(known.map(k => k.action)).size !== known.length ||
      new Set(objects.map(o => o.id)).size !== objects.length ||
      new Set(pending.map(p => p.id)).size !== pending.length) return;
  const seen = new Set([packet.source.id]);
  for (const line of packet.history) {
    if ((line.speaker !== npc && line.speaker !== player) || seen.has(line.source.id)) return;
    seen.add(line.source.id);
    const spans = parseMessageSpansWithOffsets(line.content.replace(/[“”]/gu, '"'));
    line.content = spans
      .filter(s => s.kind === "speech" || (line.speaker === player && s.kind === "narration"))
      .map(s => s.kind === "speech" ? `"${s.text}"` : s.text)
      .join(" ").slice(0, 512);
  }
  packet.history = packet.history.filter(line => line.content);
  return packet;
}

/** The reader may identify a claim about the NPC. It cannot forge an NPC
 * utterance, change the host's subject, or turn a marked thought into speech. */
function validate(packet: ContextPacket, observations: ContextObservation[]): Failure | undefined {
  const { content, player, npc, pending, objects } = packet;
  const spans = parseMessageSpansWithOffsets(content.replace(/[“”]/gu, '"'));
  let cursor = 0;
  for (const o of observations) {
    const span = spans.find(s => s.start <= o.start && o.end <= s.end);
    if (!span || o.end <= o.start || o.start < cursor || !o.text.trim() || content.slice(o.start, o.end) !== o.text ||
        (span.kind === "thought" && o.channel !== "thought") ||
        (span.kind === "ooc" && o.channel !== "ooc") ||
        (span.kind === "speech" && o.channel === "action") ||
        (span.kind === "narration" && /["*]|\(\(|\)\)/u.test(span.text)) ||
        ((span.kind === "comms" || span.kind === "styled") && ["speech", "action"].includes(o.channel))) {
      return "malformed";
    }
    cursor = o.end;
    if ([o.actor, o.speaker, o.recipient].some(a => a !== null && a !== player && a !== npc) ||
        (o.channel === "speech" && o.speaker !== player) ||
        (o.object && !objects.some(item => item.id === o.object && item.action === o.action))) {
      return "unknown_entity";
    }
    if (o.referent && !pending.some(p => p.id === o.referent && p.action === o.action)) return "stale";
    if (o.kind === "response" && (!o.referent || pending.length !== 1)) {
      o.kind = "ambiguous";
      delete o.referent;
      delete o.positive;
    }
  }
}

export function readContextualEvidence(
  input: ContextInput, reader: ContextReader, sink?: DiagnosticSink,
): ContextEvidence {
  const fail = (degraded: Failure): ContextEvidence => {
    sink?.push(diag("warn", `chat.contextual.${degraded}`, "Contextual evidence unavailable."));
    return { source: input.source, observations: [], degraded };
  };
  const packet = projectContextualInput(input);
  if (!packet) return fail("invalid_context");
  try {
    // Never validate against a packet the adapter could have modified.
    const result = contextEvidenceSchema.safeParse(reader(packetSchema.parse(packet)));
    if (!result.success || result.data.degraded) return fail("malformed");
    const { source, observations } = result.data;
    if (source.id !== packet.source.id || source.version !== packet.source.version) return fail("stale");
    const invalid = validate(packet, observations);
    return invalid ? fail(invalid) : result.data;
  } catch {
    return fail("unavailable");
  }
}

export type ContextLabel = Pick<ContextObservation, "kind"> &
  Partial<Omit<ContextObservation, "start" | "end">>;

/** Ideal-reader fixture adapter. The author supplies meaning, including
 * ambiguity. Missing or out-of-order substrings fail normal validation. */
export function contextualLabels(packet: ContextPacket, labels: readonly ContextLabel[]): ContextEvidence {
  let cursor = 0;
  const observations = labels.map((label): ContextObservation => {
    const text = label.text ?? packet.content;
    const start = packet.content.indexOf(text, cursor);
    cursor = start + text.length;
    return {
      actor: packet.player, speaker: packet.player, recipient: packet.npc,
      channel: "speech", mode: "current", ...label, start, end: cursor, text,
    };
  });
  return { source: packet.source, observations };
}

/** Optional deterministic controls reference the same selected proposition.
 * These shortcuts are injected explicitly, never inferred from prose. */
export function contextualControl(kind: "accept" | "withdraw", referent: string): ContextReader {
  return packet => {
    const proposition = packet.pending.find(p => p.id === referent);
    return contextualLabels(packet, [{
      kind: kind === "accept" ? "response" : "withdrawal",
      action: proposition?.action, referent, positive: kind === "accept",
    }]);
  };
}
