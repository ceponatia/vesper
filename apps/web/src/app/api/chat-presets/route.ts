import type { NextRequest } from "next/server";
import { desc, eq } from "drizzle-orm";
import { z } from "zod";
import {
  authoredRelationshipRecordSchema,
  CHAT_PREMISE_MAX_CHARS,
  socialReactionCardSchema,
} from "@/contracts";
import { jsonError, jsonOk, readBody, withUser } from "@/server/api";
import { chatScenarioPresets, db } from "@/server/db";
import { hasOwnedWardrobeItems } from "@/server/engine/chat-wardrobe-items";

/**
 * Scenario presets: reusable premise/outfit/cards/starting-relationship
 * bundles, seeded into a new conversation's state at create time (the full
 * authored record — both bands + texture — replaced the single legacy stage).
 * Small owned CRUD — `LibraryKind` graduation (sharing/cloning) stays a later
 * idea.
 */

const createBodySchema = z.object({
  name: z.string().trim().min(1).max(80),
  premise: z.string().trim().max(CHAT_PREMISE_MAX_CHARS).default(""),
  wardrobeItemIds: z.array(z.string().trim().min(1)).max(40).nullable().default(null),
  outfit: z.never().optional(),
  outfitExposed: z.never().optional(),
  socialCards: z.array(socialReactionCardSchema).default([]),
  startingRelationship: authoredRelationshipRecordSchema.default(() => authoredRelationshipRecordSchema.parse({})),
});

/** GET /api/chat-presets — the user's presets, newest first. */
export const GET = withUser(async (user) => {
  const presets = await db()
    .select({
      id: chatScenarioPresets.id,
      name: chatScenarioPresets.name,
      premise: chatScenarioPresets.premise,
      wardrobeItemIds: chatScenarioPresets.wardrobeItemIds,
      socialCards: chatScenarioPresets.socialCards,
      startingRelationship: chatScenarioPresets.startingRelationship,
    })
    .from(chatScenarioPresets)
    .where(eq(chatScenarioPresets.ownerId, user.id))
    .orderBy(desc(chatScenarioPresets.createdAt));
  return jsonOk({ presets });
});

/** POST /api/chat-presets — save a preset (e.g. "Save as preset" in the scenario modal). */
export const POST = withUser(async (user, req: NextRequest) => {
  const body = await readBody(req, createBodySchema);
  if (!body.ok) return body.response;
  const { wardrobeItemIds, name, premise, socialCards, startingRelationship } = body.value;
  if (wardrobeItemIds !== null && !(await hasOwnedWardrobeItems(user.id, wardrobeItemIds))) {
    return jsonError("invalid_wardrobe_item", "choose clothing items from your library", 400);
  }
  const [created] = await db()
    .insert(chatScenarioPresets)
    .values({ ownerId: user.id, name, premise, wardrobeItemIds, socialCards, startingRelationship })
    .returning({ id: chatScenarioPresets.id });
  if (!created) return jsonError("internal", "preset insert failed", 500);
  return jsonOk({ id: created.id }, 201);
});
