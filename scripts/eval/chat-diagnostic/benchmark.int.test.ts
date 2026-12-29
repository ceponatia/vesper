import { eq } from "drizzle-orm";
import { afterAll, expect, it } from "vitest";
import { characterChatMessages as messages, db } from "@/server/db";
import { endTestPool, probeIntegrationDb, purgeOwnerRows } from "@/server/test-support";
import { choices, models, scene } from "./benchmark.mjs";
import { runVesperScene } from "./chat";

const ready = await probeIntegrationDb("benchmark.int.test", "character_chat_messages");
const owners: string[] = [];
afterAll(async () => {
  await purgeOwnerRows(owners);
  await endTestPool();
});

// Fake narration tests the adapter and the real settlement boundary only.
// Exercise different branches deliberately, without grading the demo text.
it.runIf(ready)("branches on the stored reply and settles each narrator's five turns in its own chat", async () => {
  const chats = new Set<string>();
  const groups = new Set<string>();
  for (const [index, model] of models.entries()) {
    const followUp = Object.values(choices)[index];
    if (!followUp) throw new Error("Missing fixture follow-up");
    const inputs: string[] = [];
    let chatId = "";
    let visible = "";
    let decisions = 0;
    await runVesperScene(scene, model, {
      seeded(seat) {
        owners.push(seat.ownerId);
        chatId = seat.chatId;
        chats.add(chatId);
        groups.add(seat.memoryGroupId);
      },
      async choose(prior) {
        decisions++;
        expect(inputs).toHaveLength(2);
        expect(prior.content).toBe(visible);
        const [row] = await db().select().from(messages).where(eq(messages.id, prior.id));
        expect(row).toMatchObject({ chatId, role: "assistant", content: visible });
        return followUp;
      },
      start(_, input) {
        inputs.push(input);
        visible = "";
      },
      delta(text) { visible += text; },
      ready() {},
      failNext() { throw new Error("Unexpected fault injection"); },
      async end(evidence) {
        expect(evidence).toMatchObject({
          accepted: visible,
          reply: { chatId, meta: { narratorRun: { lane: "legacy_chat", promptSource: "production", modelId: model } } },
          records: { states: [{ chatId }] },
        });
      },
    });
    expect(decisions).toBe(1);
    expect(inputs).toEqual(scene.steps.map(step => "branch" in step ? followUp : step.input));
    const persisted = await db().select().from(messages).where(eq(messages.chatId, chatId)).orderBy(messages.createdAt);
    expect(persisted.filter(row => row.role === "user").map(row => row.content)).toEqual(inputs);
    expect(persisted.filter(row => row.role === "assistant")).toHaveLength(inputs.length);
  }
  expect(chats.size).toBe(models.length);
  expect(groups.size).toBe(models.length);
}, 30_000);
