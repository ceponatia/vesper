import { and, eq, inArray } from "drizzle-orm";
import { z } from "zod";
import {
  garmentActorForCharacter,
  GARMENT_PLAYER_ACTOR,
  type AffordanceSubjectId,
  type NpcSceneChronologyPlan,
} from "@/contracts";
import { parseOrNull } from "@/lib/parse";
import { characterChatState, db } from "../../db";
import { chatContactMaterialAtCut, type ChatContactMaterialSource } from "../chat-contact/material";
import { CHAT_CONTACT_PLAYER_SUBJECT } from "../chat-contact/identity";
import type { NpcSceneMaterialCut } from "./execute";
import { loadChatScenario } from "../chat-state/store";
import { resolveChatWardrobe, resolvePlayerWardrobe, playerWornIds } from "../chat-wardrobe";
import type { ChatNpcSceneDecisionHandle } from "./orchestration";

// ---------------------------------------------------------------------------
// The POST-settle garment cut (contact starts only)
// ---------------------------------------------------------------------------

/**
 * The per-member state columns a wardrobe resolve needs, narrowed defensively.
 *
 * A row this schema cannot read is DROPPED rather than defaulted, and that is
 * the whole reason it is narrowed here at all: the empty default ("nothing worn,
 * nothing described") is what the three-way material law reads as BARE SKIN, and
 * a body whose row would not parse has not earned that claim. Dropping it leaves
 * the subject out of the cut, which the executor reads as `unavailable` — silence.
 */
const npcSceneWardrobeRowSchema = z.object({
  wornItemIds: z.array(z.string()),
  wardrobeKnown: z.boolean(),
  outfit: z.string(),
});

/**
 * Every body's material answer at the POST-settle garment cut — the read a
 * contact start's two-sided material composes. It is the current garment store
 * and per-actor coverage taken from the RELOADED post-settle garment cut, never
 * from the pre-settle scenario.
 *
 * Reloaded, not carried. `finalizeChatState`, the per-member settle, and the
 * ensemble garment reconcile all rewrite the wardrobe AFTER the digest was cut,
 * so the pipeline's `scenario` variable describes clothes that may no longer be
 * on anybody. This runs the SAME derivation the player leg runs pre-prompt
 * (`chatContactMaterialAtCut`) against the scenario as it stands now.
 *
 * **Only called when an admitted start actually needs it.** The derivation costs
 * a scenario load, a state read, and one wardrobe resolve per body; the
 * overwhelming majority of replies propose no contact at all, and a map nobody
 * reads is pure latency inside the exchange lock. An empty map is not a fallback
 * — it is the correct value when no start exists to consult it.
 *
 * The PLAYER is always in the map: they are the usual target of "she takes your
 * hand", and their wardrobe obeys the identical three-way law (modelled /
 * dressed-but-unmodellable / genuinely bare).
 */
export async function loadNpcSceneMaterialCut(
  handle: Extract<ChatNpcSceneDecisionHandle, { kind: "live" }>,
): Promise<NpcSceneMaterialCut> {
  const sink = handle.sink;
  const material = new Map<AffordanceSubjectId, ChatContactMaterialSource>();
  const scenario = await loadChatScenario(handle.chatId, sink);
  if (scenario === null) return material;

  const characterIds = handle.roster.map((member) => member.characterId);
  const stateRows =
    characterIds.length > 0
      ? await db()
          .select({
            characterId: characterChatState.characterId,
            wornItemIds: characterChatState.wornItemIds,
            wardrobeKnown: characterChatState.wardrobeKnown,
            outfit: characterChatState.outfit,
          })
          .from(characterChatState)
          .where(
            and(eq(characterChatState.chatId, handle.chatId), inArray(characterChatState.characterId, characterIds)),
          )
      : [];
  const stateById = new Map(stateRows.map((row) => [row.characterId, row]));

  for (const member of handle.roster) {
    const row = stateById.get(member.characterId);
    // A roster member with no persisted state row has no wardrobe this cut can
    // speak for. Leaving them OUT of the map is the honest answer: the executor
    // reads an absent key as `unavailable`, and a start naming them falls silent
    // rather than resolving against an invented empty wardrobe.
    if (row === undefined) continue;
    const wardrobeState = parseOrNull(npcSceneWardrobeRowSchema, row, sink, "character_chat_state.wardrobe");
    if (wardrobeState === null) continue;
    const actorId = garmentActorForCharacter(member.characterId);
    const resolved = await resolveChatWardrobe(
      { ...wardrobeState, garments: scenario.garments, garmentActorId: actorId },
      handle.ownerId,
      member.profile,
      sink,
    );
    material.set(
      member.subjectId,
      chatContactMaterialAtCut({
        store: scenario.garments,
        actorId,
        ...(resolved.worn === undefined ? {} : { worn: resolved.worn }),
        visibility: resolved.partVisibility,
        environment: scenario.environment,
        clockMinutes: scenario.clockMinutes,
        freeTextOutfit: wardrobeState.outfit,
        wornItemIds: wardrobeState.wornItemIds,
        ...(sink === undefined ? {} : { sink }),
      }).material,
    );
  }

  const playerWardrobe = await resolvePlayerWardrobe(
    scenario.playerState,
    handle.ownerId,
    handle.playerPersona,
    sink,
    scenario.garments,
  );
  material.set(
    CHAT_CONTACT_PLAYER_SUBJECT,
    chatContactMaterialAtCut({
      store: scenario.garments,
      actorId: GARMENT_PLAYER_ACTOR,
      ...(playerWardrobe.worn === undefined ? {} : { worn: playerWardrobe.worn }),
      visibility: playerWardrobe.partVisibility,
      environment: scenario.environment,
      clockMinutes: scenario.clockMinutes,
      freeTextOutfit: scenario.playerState.overlay,
      wornItemIds: playerWornIds(scenario.playerState, handle.playerPersona),
      ...(sink === undefined ? {} : { sink }),
    }).material,
  );
  return material;
}

/** Does this plan hold a contact START — the only action that consults the garment cut? */
export function planNeedsMaterialCut(plan: NpcSceneChronologyPlan): boolean {
  return plan.actions.some(
    (action) => action.source === "tier2" && action.entry.candidate.kind === "start",
  );
}
