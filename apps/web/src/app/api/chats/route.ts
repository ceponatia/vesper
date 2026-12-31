import { findPlaytestFixture, startPlaytest, hasOwnedWardrobeItems, editChatState, saveChatScenario, seedChatRelationships, seedChatScenario, loadWorldPrimary, worldCardAvatar, worldCardName, worldChatCondition } from "@/server/engine";
import type { NextRequest } from "next/server";
import { and, desc, eq, inArray, isNull, or, sql } from "drizzle-orm";
import { z } from "zod";
import {
  activeConditionSchema,
  characterProfileSchema,
  CHAT_DEFAULT_CALENDAR_START,
  deriveEmotionLabel,
  effectiveTraitValue,
  emptyCharacterProfile,
  milestoneSchema,
  readChatMeters,
  NEUTRAL_MOOD_METER,
  regardBandForValue,
  regardBandToStageId,
  socialReactionCardSchema,
  authoredRecordToLive,
  authoredRelationshipRecordSchema,
  unseenMilestoneReason,
} from "@/contracts";
import { lifeStageForAge } from "@/contracts/world/life-stage";
import { calendarStartSchema } from "@/lib/clock";
import { newId } from "@/lib/ids";
import { parseOr } from "@/lib/parse";
import { jsonError, jsonOk, readBody, withUser } from "@/server/api";
import { characterChats, characterChatState, characters, chatParticipants, chatScenarioPresets, db } from "@/server/db";
import { loadOwnedRoster, resolveChatMemoryGroupId } from "./owned";

/**
 * The conversations collection (docs/character-chat/). GET lists the user's conversations
 * (the Chats page / the editor tab's picker); POST creates one — with the D7 memory choice:
 * "shared" reuses each character's existing memory group (the relationship remembers),
 * "fresh" mints a clean island (an alternate universe). One character can host many
 * conversations. A conversation can hold a roster of up to 4 characters — the first is the
 * primary participant the exchange pipeline runs against; the rest are inert until the
 * multi-character substrate ships.
 */

/** Cap on listed conversations (recency-ordered; nobody scrolls past this in v1). */
const LIST_LIMIT = 100;

/**
 * Roster cap: creation groundwork accepts up to 4 characters; the conversation
 * experience itself stays 1-on-1 with the primary (sort 0) until the
 * multi-character substrate ships.
 */
const MAX_CHAT_PARTICIPANTS = 4;

const createBodySchema = z.object({
  /** Selection order matters: the first id is the primary participant (sort 0). */
  characterIds: z.array(z.string().min(1)).min(1).max(MAX_CHAT_PARTICIPANTS),
  title: z.string().trim().max(120).optional(),
  /** D7: continue the shared history, or a vanilla fresh start. */
  memory: z.enum(["shared", "fresh"]),
  /** Seed the new conversation's scenario from a saved preset. */
  presetId: z.string().min(1).optional(),
  scenarioId: z.string().min(1).max(80).optional(),
});

const listMetersSchema = z.record(z.string(), z.number());
const listConditionsSchema = z.array(activeConditionSchema);
const listLoopsSchema = z.array(z.string());
const listMilestonesSchema = z.array(milestoneSchema);

/**
 * GET /api/chats?characterId=…&archived=1 — the user's conversations, newest first.
 * Each row carries the relationship-stage + mood chips (derived server-side from the
 * participant's last-persisted state row, the same projection as `chatStateSnapshot`
 * — no drift-on-read; a list is a glance, not a turn). No state row yet ⇒ null chips.
 */
export const GET = withUser(async (user, req: NextRequest) => {
  const url = new URL(req.url);
  const characterId = url.searchParams.get("characterId") ?? undefined;
  const archived = url.searchParams.get("archived") === "1";

  const rows = await db()
    .select({
      id: characterChats.id,
      title: characterChats.title,
      archivedAt: characterChats.archivedAt,
      lastMessageAt: characterChats.lastMessageAt,
      characterId: sql<string>`case when ${worldChatCondition} then ${characterChats.simPrimaryActorId} else ${characters.id} end`,
      characterName: sql<string>`case when ${worldChatCondition} then ${worldCardName} else ${characters.name} end`,
      avatarImageId: sql<string | null>`case when ${worldChatCondition} then ${worldCardAvatar} else ${characters.avatarImageId} end`,
      profile: characters.profile,
      regard: characterChatState.regard,
      meters: characterChatState.meters,
      lastSleepEndedAtMinutes: characterChatState.lastSleepEndedAtMinutes,
      conditions: characterChatState.conditions,
      openLoops: characterChatState.openLoops,
      milestones: characterChatState.milestones,
      milestonesSeenAt: characterChats.milestonesSeenAt,
      clockMinutes: characterChats.clockMinutes,
      calendarStart: characterChats.calendarStart,
      // Successor lane marker: the hub's delete confirm must say the WORLD goes
      // too for these rows.
      engineAuthority: characterChats.engineAuthority,
      lastLine: sql<string | null>`(
        select left(m.content, 160) from character_chat_messages m
        where m.chat_id = ${characterChats.id}
        order by m.created_at desc limit 1
      )`,
    })
    .from(characterChats)
    // One list row per chat: the card shows the PRIMARY participant (sort 0);
    // a multi-character roster must not fan the list out per participant.
    .leftJoin(chatParticipants, and(
      inArray(characterChats.engineAuthority, ["legacy_chat", "successor_shadow"]),
      eq(chatParticipants.chatId, characterChats.id), eq(chatParticipants.sort, 0),
    ))
    .leftJoin(characters, eq(characters.id, chatParticipants.characterId))
    .leftJoin(
      characterChatState,
      and(
        eq(characterChatState.chatId, characterChats.id),
        eq(characterChatState.characterId,
          sql`case when ${worldChatCondition} then ${characterChats.simPrimaryActorId} else ${chatParticipants.characterId} end`),
      ),
    )
    .where(
      and(
        eq(characterChats.ownerId, user.id),
        or(worldChatCondition, sql`${characters.id} is not null`),
        archived ? sql`${characterChats.archivedAt} is not null` : isNull(characterChats.archivedAt),
        // Membership filter checks the whole roster, not just the primary.
        ...(characterId
          ? [
              sql`case when ${worldChatCondition} then exists (select 1 from world_chat_members wm where wm.chat_id = ${characterChats.id} and wm.actor_id = ${characterId}) else exists (select 1 from chat_participants cp where cp.chat_id = ${characterChats.id} and cp.character_id = ${characterId}) end`,
            ]
          : []),
      ),
    )
    .orderBy(desc(characterChats.lastMessageAt))
    .limit(LIST_LIMIT);

  const chats = await Promise.all(rows.map(async ({ profile, regard, meters, lastSleepEndedAtMinutes, conditions, openLoops, milestones, milestonesSeenAt, clockMinutes, calendarStart, engineAuthority, ...rest }) => {
    // A successor chat owns a whole simulated world that dies with it (E20-1) —
    // one boolean so the hub's confirm dialog can say so.
    const isSuccessor = engineAuthority !== "legacy_chat";
    // "Has something to say": a pure read-time derivation — never a job, never the
    // wall clock. An open loop is a conversational cue, not an appointment reminder;
    // otherwise use a milestone unseen since the player
    // last OPENED the chat (the seen-cursor, stamped by the conversation mount).
    const loops = parseOr(listLoopsSchema, openLoops ?? [], [], undefined, "character_chat_state.open_loops");
    const parsedMilestones = parseOr(listMilestonesSchema, milestones ?? [], [], undefined, "character_chat_state.milestones");
    const parsedCalendarStart = parseOr(
      calendarStartSchema,
      calendarStart,
      CHAT_DEFAULT_CALENDAR_START,
      undefined,
      "character_chats.calendar_start",
    );
    const say =
      (loops.some((loop) => loop.trim()) ? (isSuccessor ? loops[0]?.trim() : "Something left to talk about") : "") ||
      (unseenMilestoneReason(parsedMilestones, milestonesSeenAt ?? new Date()) ?? "");
    if (regard === null) return { ...rest, regardBand: null, emotion: null, say, isSuccessor };
    const parsedMeters = parseOr(listMetersSchema, meters ?? {}, {}, undefined, "character_chat_state.meters");
    const parsedConditions = parseOr(listConditionsSchema, conditions ?? [], [], undefined, "character_chat_state.conditions");
    // Only rows with state need schedule and temperament for mood chips.
    const prof = engineAuthority === "successor_narrative_view" || engineAuthority === "successor_authoritative"
      ? (await loadWorldPrimary(rest.id))?.profile ?? emptyCharacterProfile()
      : parseOr(characterProfileSchema, profile ?? {}, emptyCharacterProfile(), undefined, "characters.profile");
    const band = regardBandForValue(regard);
    // Mirrors chatStateSnapshot's mood-chip inputs: the meters through the one
    // derived-read path (energy against the character's own sleep pressure); chat
    // is an intimate-capable 1-on-1, dominance tilts a low-valence read angry vs sad.
    const reads = readChatMeters(parsedMeters, {
      clockMinutes: clockMinutes ?? 0,
      calendarStart: parsedCalendarStart,
      schedule: prof.schedule,
      lastSleepEndedAtMinutes: lastSleepEndedAtMinutes ?? null,
      conditions: parsedConditions,
    });
    const emotion = deriveEmotionLabel({
      mood: reads.mood ?? NEUTRAL_MOOD_METER,
      arousal: reads.arousal ?? 0,
      stress: reads.stress ?? 0,
      energy: reads.energy ?? 1,
      affinityStage: regardBandToStageId(band.id),
      conditions: parsedConditions,
      intimateContext: true,
      dominance: effectiveTraitValue(prof.traits, "social.dominance"),
    });
    return {
      ...rest,
      regardBand: { id: band.id, label: band.label },
      emotion: { label: emotion.emotion, intensity: emotion.intensity },
      say,
      isSuccessor,
    };
  }));

  return jsonOk({ chats });
});

/** POST /api/chats — create a conversation with the D7 memory choice. */
export const POST = withUser(async (user, req: NextRequest) => {
  const body = await readBody(req, createBodySchema);
  if (!body.ok) return body.response;
  const { memory } = body.value;
  const characterIds = [...new Set(body.value.characterIds)];

  // Owner-strict roster in selection order (first = primary participant, sort 0);
  // null ⇒ at least one id isn't the caller's, and the whole create 404s.
  const roster = await loadOwnedRoster(user.id, characterIds);
  const primary = roster?.[0];
  if (!roster || !primary) return jsonError("not_found", "character not found", 404);

  if (body.value.scenarioId) {
    if (body.value.characterIds.length !== 1 || memory !== "fresh" || body.value.presetId) {
      return jsonError("invalid_scenario", "Choose one character and fresh memory, without a saved preset.", 400);
    }
    const fixture = findPlaytestFixture(body.value.scenarioId);
    if (!fixture) return jsonError("not_found", "scenario not found", 404);
    const profile = parseOr(characterProfileSchema, primary.profile ?? {}, emptyCharacterProfile(), undefined, "characters.profile");
    if (lifeStageForAge(profile.age)?.minor !== false) {
      return jsonError("adult_character_required", "Choose a character with a confirmed adult age for this scenario.", 400);
    }
    return jsonOk(await startPlaytest({
      ownerId: user.id, characterId: primary.id, profile, fixture, title: body.value.title,
    }), 201);
  }

  const [preset] = body.value.presetId
    ? await db()
      .select({
        premise: chatScenarioPresets.premise,
        wardrobeItemIds: chatScenarioPresets.wardrobeItemIds,
        socialCards: chatScenarioPresets.socialCards,
        startingRelationship: chatScenarioPresets.startingRelationship,
      })
      .from(chatScenarioPresets)
      .where(and(eq(chatScenarioPresets.id, body.value.presetId), eq(chatScenarioPresets.ownerId, user.id)))
      .limit(1)
    : [];
  const presetItems = z.array(z.string().min(1)).nullable().safeParse(preset?.wardrobeItemIds ?? null);
  if (!presetItems.success || (presetItems.data !== null && !(await hasOwnedWardrobeItems(user.id, presetItems.data)))) {
    return jsonError("invalid_wardrobe_item", "this preset includes clothing that can no longer be loaded", 400);
  }

  // "shared" reuses each character's existing group (any of the user's chats with that
  // character carries it); no prior chat — or "fresh" — mints a new island per character.
  const participantRows: Array<{ characterId: string; memoryGroupId: string; sort: number }> = [];
  let primaryMemoryGroupId = "";
  for (const [sort, member] of roster.entries()) {
    const memoryGroupId = await resolveChatMemoryGroupId(user.id, member.id, memory, newId());
    participantRows.push({ characterId: member.id, memoryGroupId, sort });
    if (sort === 0) primaryMemoryGroupId = memoryGroupId;
  }

  // A group chat with no explicit title auto-titles from the roster ("Sabrina & Mara")
  // so the Chats list (which shows the primary's card) still reads as a group.
  const title = body.value.title ?? (roster.length > 1 ? roster.map((c) => c.name).join(" & ").slice(0, 120) : "");

  const chatId = newId();
  await db().transaction(async (tx) => {
    await tx.insert(characterChats).values({ id: chatId, ownerId: user.id, title });
    await tx.insert(chatParticipants).values(participantRows.map((row) => ({ chatId, ...row })));
  });
  // Scenario seed: the chat row was just created with
  // blank scenario defaults, so seed it from the PRIMARY's authored profile —
  // the premise pre-fill from their `playerRelationship.note` and the
  // setting-wide house rules from their own cards. A preset below overlays.
  const primaryProfile = parseOr(characterProfileSchema, primary.profile ?? {}, emptyCharacterProfile(), undefined, "characters.profile");
  await saveChatScenario(chatId, seedChatScenario(primaryProfile));
  // Matrix seeding: the roster's pairs inherit the library-default edges; the
  // in-chat matrix menu overrides on top.
  await seedChatRelationships(chatId, characterIds);

  // Preset seeding: write the scenario fields exactly the way the scenario modal
  // does — through the author-edit state path, on top of the authored seed (so the
  // character's own cards apply when the preset has none).
  // Roster semantics: the shared scene — premise + cards — seeds EVERY member; the
  // character-specific fields (equipped item IDs and the player-edge starting bands)
  // seed the primary only.
  if (preset) {
    const cards = parseOr(z.array(socialReactionCardSchema), preset.socialCards, [], undefined, "chat_scenario_presets.social_cards");
    // The preset's full authored record seeds the primary's player edge —
    // both band scalars AND the kind/history/mask texture.
    const live = authoredRecordToLive(
      parseOr(
        authoredRelationshipRecordSchema,
        preset.startingRelationship,
        authoredRelationshipRecordSchema.parse({}),
        undefined,
        "chat_scenario_presets.starting_relationship",
      ),
    );
    for (const member of roster) {
      const profile = parseOr(characterProfileSchema, member.profile ?? {}, emptyCharacterProfile(), undefined, "characters.profile");
      const isPrimary = member.id === primary.id;
      await editChatState({
        chatId,
        characterId: member.id,
        ownerId: user.id,
        profile,
        patch: {
          premise: preset.premise,
          ...(cards.length ? { activeSocialCards: cards } : {}),
          ...(isPrimary
            ? {
                ...(presetItems.data === null ? {} : { wornItemIds: presetItems.data, outfitPresetId: "" }),
                regard: live.regard,
                familiarity: live.familiarity,
                relationship: {
                  kind: live.kind,
                  history: live.history,
                  presented: live.presented,
                  looming: live.looming,
                },
              }
            : {}),
        },
      });
    }
  }
  // `memoryGroupId` is the primary participant's (the shape callers used pre-roster).
  return jsonOk({ id: chatId, memoryGroupId: primaryMemoryGroupId }, 201);
});
