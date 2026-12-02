import { and, desc, eq, inArray } from "drizzle-orm";
import {
  affordanceSubjectId,
  type CharacterProfile,
  characterProfileSchema,
  type CommittedSceneFacts,
  committedSceneFactsFor,
  currentScenePlace,
  DiagnosticCollector,
  emptyCharacterProfile,
  garmentActorForCharacter,
  garmentsAtScenePlace,
  personaToCharacterProfile,
  timeOfDayFor,
} from "@/contracts";
import { parseOr } from "@/lib/parse";
import { startJob } from "@/server/api";
import { characterChatMessages, characters, chatParticipants, db, hasLiveChatJob } from "@/server/db";
import {
  buildChatGarmentNarration,
  CHAT_CONTACT_PLAYER_SUBJECT,
  chatGarmentCuesEnabled,
  chatGarmentLookKey,
  type ChatState,
  chatVisualStateShadowInput,
  enqueueChatLookImage,
  enqueueChatPlaceImage,
  loadChatComposerModel,
  loadChatScenario,
  loadChatState,
  resolveChatWardrobe,
  resolvePlayerWardrobe,
  seedChatScenario,
  seedChatState,
} from "@/server/engine";
import { resolveChatPersona } from "@/server/players";
import { chatLookKey, lookCharactersWithRetryableReference, normalizeName, renderCharacterSceneImage, type ResolvedScenePose } from "@/server/images";
import type { VisualStateShadowInput } from "@/server/visual-state";
import { log, logDiagnostics } from "@/server/log";

export const SCENE_CHAT_CONTEXT = 6;

/** One roster member as the scene queue needs them (the `OwnedChatMember.character` slice). */
export interface QueueChatSceneMember {
  id: string;
  name: string;
  profile: unknown;
}

export interface QueueChatSceneArgs {
  userId: string;
  chatId: string;
  /**
   * The rendered SUBJECT: the selfie's sender, or the scene's focal character and
   * fallback when everyone is away. It decides who is drawn, never where the row is
   * filed — the roster's first member is the filing owner.
   */
  character: QueueChatSceneMember;
  /**
   * The full sort-ordered roster. The first member is the chat's primary
   * participant (`sort = 0`), the Gallery owner: every scene row and the job
   * payload are FILED against that id — the chat's scene strip and the Gallery
   * read by it — even when the subject is another participant (a selfie). An
   * empty roster falls back to the subject alone.
   */
  roster: readonly QueueChatSceneMember[];
  anchorMessageId?: string;
  flavor?: "selfie";
  pose?: ResolvedScenePose;
}

export async function hasLiveChatSceneJob(chatId: string): Promise<boolean> {
  return hasLiveChatJob("chat_scene_image", chatId);
}

/**
 * The state a cast member's wardrobe, look key and digest cut all resolve from.
 * A roster member with no chat-state row yet (added to the cast, never settled)
 * is not "wearing nothing" — they ride the same first-exchange seed a missing
 * row implies everywhere else, so the SAVED default outfit and its exposure
 * resolve normally instead of the render inventing casual clothing. A stored
 * row passes through untouched.
 */
export function memberSceneState(stored: ChatState | null, profile: CharacterProfile): ChatState {
  return stored ?? seedChatState(profile);
}

/** One roster member beside their stored chat state (`null` = no row yet). */
export interface SceneCastEntry {
  member: QueueChatSceneMember;
  stored: ChatState | null;
}

/**
 * Who is drawn and where the row is filed. Pure: the filing id is the FIRST
 * roster entry (the primary participant, the Gallery owner), never the subject,
 * so a selfie by a non-primary participant is still filed under the primary
 * while depicting only its sender. An empty roster files under the subject. A selfie is the
 * sender's own phone camera, so it stays single-subject whoever else is present.
 * A normal scene draws every present member in roster order; everyone away falls
 * back to the subject, so the cast is never empty.
 */
export function selectSceneCast(input: {
  subject: QueueChatSceneMember;
  flavor?: "selfie";
  /** Roster-ordered states; the first entry is the primary participant. */
  entries: readonly SceneCastEntry[];
}): { filedCharacterId: string; castStates: readonly SceneCastEntry[] } {
  const found = input.entries.find((entry) => entry.member.id === input.subject.id);
  const onlySubject: SceneCastEntry[] = [found ?? { member: input.subject, stored: null }];
  const present = input.entries.filter((entry) => (entry.stored?.presence ?? "present") === "present");
  const castStates = input.flavor === "selfie" ? onlySubject : present.length > 0 ? present : onlySubject;
  return { filedCharacterId: input.entries[0]?.member.id ?? input.subject.id, castStates };
}

/**
 * Each cast member's ACCEPTED portrait — the render's identity source
 * (`characters.accepted_avatar_image_id`), never the candidate the portrait
 * studio is showing. Owner-scoped like every other identity read, so a member
 * whose row is not this user's simply has no entry.
 *
 * A member with nothing accepted maps to null and renders from their textual
 * description, exactly as a character with no portrait at all does.
 */
async function acceptedPortraits(characterIds: readonly string[], ownerId: string): Promise<Map<string, string>> {
  if (characterIds.length === 0) return new Map();
  const rows = await db()
    .select({ id: characters.id, acceptedAvatarImageId: characters.acceptedAvatarImageId })
    .from(characters)
    .where(and(inArray(characters.id, [...characterIds]), eq(characters.ownerId, ownerId)));
  const accepted = new Map<string, string>();
  for (const row of rows) {
    if (row.acceptedAvatarImageId !== null) accepted.set(row.id, row.acceptedAvatarImageId);
  }
  return accepted;
}

/** Resolve the same solo subject the manual scene queue would draw. */
export async function readScenePoseSubject(
  chatId: string,
  subject: QueueChatSceneMember,
  roster: readonly QueueChatSceneMember[],
): Promise<QueueChatSceneMember | null> {
  return db().transaction(async (reader) => {
    const entries: SceneCastEntry[] = [];
    for (const member of roster.length > 0 ? roster : [subject]) {
      entries.push({ member, stored: await loadChatState(chatId, member.id, undefined, reader) });
    }
    const { castStates } = selectSceneCast({ subject, entries });
    return castStates.length === 1 ? castStates[0]?.member ?? null : null;
  }, { isolationLevel: "repeatable read", accessMode: "read only" });
}

/** Queue one detached character-chat scene render with its persisted model/provider choice. */
export async function queueChatScene(args: QueueChatSceneArgs): Promise<string | null> {
  // Queue-side sink (docs/resilience.md §8): this queue is fire-and-forget with
  // no route sink, so a wardrobe that failed to load, a profile that failed to
  // parse, or a digest cut assembled degraded used to leave NO record — the
  // render quietly drew the fallback. Collected here and replayed at their own
  // severities, the same drain the chat-look and scene lanes run.
  const collected = new DiagnosticCollector();
  try {
    if (await hasLiveChatSceneJob(args.chatId)) return null;

    // BOTH roles now, on the same total row budget: the shot planner used to read only
    // the narrator's replies, and "I come up behind her" is almost always the PLAYER's
    // sentence — so a camera it could never learn about was the single largest source of
    // the front-facing default being wrong. The two lists stay separate; `recentChat`
    // keeps its meaning of assistant rows only, unchanged for every consumer, and the
    // anchor keeps pointing at the newest assistant row.
    const recent = await db()
      .select({
        id: characterChatMessages.id,
        content: characterChatMessages.content,
        role: characterChatMessages.role,
      })
      .from(characterChatMessages)
      .where(eq(characterChatMessages.chatId, args.chatId))
      .orderBy(desc(characterChatMessages.createdAt))
      .limit(SCENE_CHAT_CONTEXT);
    const recentChat = recent
      .filter((row) => row.role === "assistant")
      .map((row) => row.content)
      .reverse();
    const recentPlayerChat = recent
      .filter((row) => row.role === "user")
      .map((row) => row.content)
      .reverse();
    const anchorMessageId = args.anchorMessageId ?? recent.find((row) => row.role === "assistant")?.id;

    // Read separately from the scenario, and outside it, on purpose: the composer-model
    // override is operational config that a retake must not revert (chat-state/snapshots.ts).
    const composerModel = await loadChatComposerModel(args.chatId);

    // Who is in the shot. Chat tracks no per-character location — `presence` is
    // its only location-like state, so "both in the same room" and "both present"
    // are the same claim. An away member is offstage living their own life and is
    // not drawn into the picture. A selfie is the sender's own phone camera, so it
    // stays single-subject whoever else is in the room.
    const roster = args.roster.length > 0 ? args.roster : [args.character];
    // The scene gets one committed wardrobe cut, not a mix of participant and
    // shared garment rows from either side of a concurrent save.
    const { scenario, states } = await db().transaction(async (reader) => {
      const scenario = await loadChatScenario(args.chatId, collected, reader);
      const states: SceneCastEntry[] = [];
      for (const member of roster) {
        states.push({ member, stored: await loadChatState(args.chatId, member.id, collected, reader) });
      }
      return { scenario, states };
    }, { isolationLevel: "repeatable read", accessMode: "read only" });
    // Everyone away is not a reason to render an empty room: the pure selection falls
    // back to the subject, so the cast is never empty.
    const { filedCharacterId, castStates } = selectSceneCast({
      subject: args.character,
      flavor: args.flavor,
      entries: states,
    });
    // Character names are NOT unique, and every downstream binding is by name —
    // the plan's roster map, the composer's dedupe, the prompt's reference set.
    // Two same-named people collapse into one there, so the model cannot tie each
    // face to its own reference and the cast clause never fires. The lab refuses
    // this outright, which is right for an experiment; a player-facing render
    // degrades instead (docs/resilience.md) and draws the first of the pair.
    const castNames = new Set<string>();
    const cleanCast = castStates.filter(({ member }) => {
      const key = member.name.trim().toLowerCase();
      if (key && castNames.has(key)) {
        log.warn("chat_scene", "two present characters share a name — rendering only the first", {
          chatId: args.chatId,
          name: member.name,
        });
        return false;
      }
      castNames.add(key);
      return true;
    });

    const player = await resolveChatPersona({ ownerId: args.userId, chatId: args.chatId });
    // The viewer's own sheet, through the one persona→character adapter. An
    // embodied first-person frame states the skin and build of the limbs it
    // crops in; without them the viewer's arms change colour between shots and
    // read as a different person reaching in. It never makes the player a
    // subject — no cut, no identity reference, no place in the subject count.
    const playerProfile = player.profile ? personaToCharacterProfile(player.profile) : undefined;
    const playerWardrobe = scenario
      ? await resolvePlayerWardrobe(scenario.playerState, args.userId, player.profile, collected, scenario.garments)
      : null;

    const place = scenario ? currentScenePlace(scenario.sceneMemory) : null;
    const roomBase = place
      ? place.sketch?.trim() || [place.name, place.details.join("; ")].filter(Boolean).join(" — ")
      : undefined;
    const floorGarments = scenario && place
      ? garmentsAtScenePlace(scenario.garments, place.name)
        .filter((item) => item.definitionId && item.locus.kind === "scene" && item.locus.anchor === "on the floor")
        .map((item) => item.name.trim())
        .filter(Boolean).slice(0, 6)
      : [];
    const room = floorGarments.length
      ? [roomBase, `Clothing on the floor (room props, not worn or held): ${floorGarments.join(", ")}.`]
        .filter(Boolean).join(" ")
      : roomBase;

    // Wardrobe, look key and garment notes are all per-person, so they resolve per
    // cast member rather than once for the chat. The garment narration is called
    // one actor at a time deliberately: its notes are possessive-labelled, and a
    // single combined call returns one flat list that the composer would then
    // attach to whichever character it was handed to — dressing one person in
    // another's clothes.
    const accepted = await acceptedPortraits(
      cleanCast.map(({ member }) => member.id),
      args.userId,
    );
    const castDetail = await Promise.all(
      cleanCast.map(async ({ member, stored }) => {
        const profile = parseOr(
          characterProfileSchema,
          member.profile ?? {},
          emptyCharacterProfile(),
          collected,
          "characters.profile",
        );
        const actor = garmentActorForCharacter(member.id);
        // Stored row or the first-exchange seed (`memberSceneState`): a member
        // whose row has not settled yet used to skip resolution entirely —
        // wardrobe null → outfit "" → the prompt invented casual clothing over
        // the character's SAVED default outfit.
        const state = memberSceneState(stored, profile);
        const wardrobe = await resolveChatWardrobe(
          {
            ...state,
            ...(scenario ? { garments: scenario.garments } : {}),
            garmentActorId: actor,
          },
          args.userId,
          profile,
          collected,
        );
        const lookKey = chatLookKey({
          wornItemIds: wardrobe.wornItemIds,
          overlay: wardrobe.overlay,
          exposure: wardrobe.exposure,
          attributeOverlays: state.attributeOverlays,
          ...(scenario
            ? { garmentKey: chatGarmentLookKey(scenario.garments, [actor], scenario.clockMinutes) }
            : {}),
          // Must match the look-mint job's key term for term, or the two gates disagree.
          hairOcclusion: wardrobe.hairOcclusion,
        });
        const garmentNotes =
          scenario && chatGarmentCuesEnabled()
            ? buildChatGarmentNarration({
                store: scenario.garments,
                atMinutes: scenario.clockMinutes,
                ...(place ? { placeName: place.name } : {}),
                actors: [
                  {
                    actorId: actor,
                    label: member.name,
                    possessive: `${member.name}'s`,
                    visibility: wardrobe.partVisibility,
                  },
                ],
              }).sceneNotes
            : undefined;
        return {
          member: {
            characterId: member.id,
            name: member.name,
            profile,
            // The ACCEPTED portrait, not the candidate: a portrait the owner is
            // still trying out never becomes the face this scene renders.
            identityImageId: accepted.get(member.id) ?? null,
            outfit: wardrobe.garments,
            wardrobeAuthority: wardrobe.sceneWardrobe,
            outfitExposed: wardrobe.exposed,
            exposure: wardrobe.exposure,
            hairOcclusion: wardrobe.hairOcclusion,
            garmentNotes,
            meters: state.meters,
            conditions: state.conditions,
            // The same persisted overlays the look key above hashes — the render
            // has to RESOLVE them too, or a recorded haircut invalidates the
            // anchor without ever reaching the prompt that describes the hair.
            attributeOverlays: state.attributeOverlays,
            lookKey,
          },
          // Kept beside the member for this person's visual cut below — the
          // SAME state and wardrobe resolution the member's fields came from,
          // never a second load or seed that could disagree with them.
          state,
          wardrobe,
        };
      }),
    );
    const cast = castDetail.map((detail) => detail.member);

    // The cast digest cut: hand the render
    // EVERY drawn member's committed chat cut as a camera-less shadow input,
    // through the SHARED factory the inspector preview uses. The render binds
    // the resolved plan's committed camera into each subject's own selection
    // pass and produces that person's plan-spec fields from their digest — one
    // field production for the focal and the rest alike.
    //
    // The continuity ids come from ONE query over the whole cast rather than a
    // lookup per person: a full room would otherwise pay a round trip per face
    // on the tail of a turn that has already spent its budget.
    const participants = await db()
      .select({ characterId: chatParticipants.characterId, memoryGroupId: chatParticipants.memoryGroupId })
      .from(chatParticipants)
      .where(
        and(
          eq(chatParticipants.chatId, args.chatId),
          inArray(
            chatParticipants.characterId,
            castDetail.map((detail) => detail.member.characterId),
          ),
        ),
      );
    const memoryGroups = new Map(participants.map((row) => [row.characterId, row.memoryGroupId]));
    // A job-local cut id, one for the whole cast: the render realizes the cuts
    // it assembles, so the digest's `forCutId` gate matches by construction and
    // the row's provenance names the moment it was asked over.
    const cutId = `chat_scene:${anchorMessageId ?? args.chatId}`;
    const subjectVisuals = new Map<string, Omit<VisualStateShadowInput, "sink" | "camera">>();
    for (const detail of castDetail) {
      const memoryGroupId = memoryGroups.get(detail.member.characterId);
      if (memoryGroupId === undefined) {
        // A structurally guaranteed row is missing — corrupt membership. This
        // member gets no cut, and there is no per-member fallback to degrade
        // them to: the compiled prompt program is the scene's only prompt path,
        // so a member with no cut is a member the render cannot describe. The
        // queue records the missing row here and hands the render the cuts it
        // could build; the render then refuses the whole scene before provider
        // spend rather than drawing a cast one person short
        // (`images.scene_render.cast_mismatch`).
        log.warn("chat_scene", "no participant row for scene subject — visual digest skipped", {
          chatId: args.chatId,
          characterId: detail.member.characterId,
        });
        continue;
      }
      subjectVisuals.set(
        detail.member.characterId,
        chatVisualStateShadowInput({
          characterId: detail.member.characterId,
          memoryGroupId,
          cutId,
          cut: {
            profile: detail.member.profile,
            // The stored-or-seeded state this member's own fields resolved from
            // above, and the wardrobe resolution that rode it.
            state: detail.state,
            scenario: scenario ?? seedChatScenario(detail.member.profile),
            wardrobe: detail.wardrobe,
            owner: args.userId,
          },
          sink: collected,
        }),
      );
    }
    // What the chat's typed movements have actually COMMITTED about each cast member and the
    // player — posture, facing, distance, touch. A provenance-carrying fact outranks anything
    // the shot planner infers from prose, so these reach it as authoritative context and clamp
    // its camera proposal. Sparse coverage is expected while the typed-movement lane gathers
    // data: a member with nothing committed is simply absent from the map, and an empty map
    // leaves the shot planner's own camera proposal unclamped. Nothing is written back — the
    // resolved camera lives and dies inside one render job.
    const committedScene = new Map<string, CommittedSceneFacts>();
    if (scenario) {
      for (const member of cast) {
        const facts = committedSceneFactsFor(
          scenario.scene,
          affordanceSubjectId(member.characterId),
          CHAT_CONTACT_PLAYER_SUBJECT,
        );
        if (Object.keys(facts).length > 0) committedScene.set(normalizeName(member.name), facts);
      }
    }

    // A manual pose uses exactly its two references, never a generated look or
    // a place asset. Don't start or retry jobs for references it won't consume.
    if (!args.pose) {
      if (place?.sketch && !place.imageId) {
        void enqueueChatPlaceImage({ chatId: args.chatId, characterId: args.character.id, placeName: place.name });
      }
      void lookCharactersWithRetryableReference(args.userId, args.chatId, cast.map(({ characterId }) => characterId))
        .then((ids) => Promise.all(ids.map((characterId) => enqueueChatLookImage({ chatId: args.chatId, characterId, retryOnly: true }))))
        .catch(() => log.warn("images", "Could not check background chat reference recovery", { chatId: args.chatId }));
    }

    const job = await startJob({
      type: "chat_scene_image",
      ownerId: args.userId,
      chatId: args.chatId,
      payload: {
        chatId: args.chatId,
        characterId: filedCharacterId,
        sceneModel: scenario?.sceneModel ?? "reference",
        // Only when overridden: on the default this key is absent, so a job row can be
        // read as "whatever the app default was" rather than pinning a value nobody chose.
        ...(composerModel ? { composerModel } : {}),
        ...(args.flavor ? { flavor: args.flavor } : {}),
        ...(args.pose ? { pose: args.pose } : {}),
      },
      run: async () => ({
        imageId: await renderCharacterSceneImage({
          characterId: filedCharacterId,
          userId: args.userId,
          cast,
          room,
          timeOfDay: scenario ? timeOfDayFor(scenario.clockMinutes, scenario.calendarStart) : undefined,
          recentChat,
          recentPlayerChat,
          committedScene,
          playerExposure: playerWardrobe?.exposure,
          ...(playerProfile ? { playerProfile } : {}),
          chatId: args.chatId,
          anchorMessageId,
          flavor: args.flavor,
          place: place?.imageId ? { name: place.name, imageId: place.imageId } : undefined,
          sceneModel: scenario?.sceneModel,
          composerModel,
          subjectVisuals,
          ...(args.pose ? { pose: args.pose, poseCastIsSolo: castStates.length === 1 } : {}),
        }),
      }),
    });
    if (!job.ok) {
      log.info("chat_scene", "scene render capped by concurrent job limit", {
        chatId: args.chatId,
        active: job.active,
        limit: job.limit,
      });
      return null;
    }
    return job.jobId;
  } catch (error) {
    log.warn("chat_scene", "failed to queue chat scene", {
      chatId: args.chatId,
      error: error instanceof Error ? error.message : String(error),
    });
    return null;
  } finally {
    logDiagnostics("chat_scene", collected.items, { chatId: args.chatId, characterId: args.character.id });
  }
}
