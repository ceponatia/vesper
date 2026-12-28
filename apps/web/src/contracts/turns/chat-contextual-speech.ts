import { contextActionSchema, type ContextAction } from "@vesper/simulation-core/contracts/activities";
import { z } from "zod";

// The host binds ONE question to its speaker and scope before narration.
// Only host-authored phrasing can carry authority in the ideal-reader pilot.
const wording = {
  tea: {
    subject: "tea", object: "the tea", started: "Here’s to tea.",
    plain: "Would you like to have tea with me?", warm: "Fancy sharing a pot of tea with me?",
  },
  cards: {
    subject: "a game of cards", object: "the deck", started: "Let’s play cards.",
    plain: "Would you like to play cards with me?", warm: "Up for a game of cards with me?",
  },
  help: {
    subject: "help with the box", object: "the box", started: "I’ll help with the box.",
    plain: "Would you like me to help with the box?", warm: "Could I give you a hand with the box?",
  },
} satisfies Record<ContextAction, Record<"subject" | "object" | "plain" | "warm" | "started", string>>;

const speech = z.strictObject({
  proposition: z.string().min(1),
  speaker: z.string().min(1),
  audience: z.string().min(1),
  action: contextActionSchema,
  phase: z.enum(["offered", "conditional", "accepted", "started", "self"]),
  conditions: z.array(z.literal("after-dinner")).max(1),
  voice: z.enum(["plain", "warm"]),
});
type SpeechSpec = z.infer<typeof speech>;

function protectedLine(spec: SpeechSpec) {
  const words = wording[spec.action];
  switch (spec.phase) {
    case "offered": return `“${words[spec.voice]}”`;
    case "conditional": return `“Let’s wait until after dinner for ${words.subject}.”`;
    case "accepted": return `“All right, ${words.subject} when you’re ready.”`;
    case "started": return `“${words.started}”`;
    case "self": return `“I’m picking up ${words.object}.”`;
  }
}

export const contextualSpeechSchema = speech.extend({ line: z.string() }).refine(spec =>
  spec.speaker !== spec.audience && spec.line === protectedLine(spec)
  && (spec.phase !== "conditional" || spec.conditions.length === 1)
  && (!["offered", "self"].includes(spec.phase) || spec.conditions.length === 0));
export type ContextualSpeech = z.infer<typeof contextualSpeechSchema>;

export function renderContextualSpeech(input: unknown): ContextualSpeech | undefined {
  const parsed = speech.safeParse(input);
  if (!parsed.success) return undefined;
  const act = contextualSpeechSchema.safeParse({ ...parsed.data, line: protectedLine(parsed.data) });
  return act.success ? act.data : undefined;
}
