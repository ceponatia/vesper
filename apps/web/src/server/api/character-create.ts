import { isDeepStrictEqual } from "node:util";
import {
  emptyCharacterProfile,
  materializeBodyDefaults,
  seedBodyConfigFromAttributes,
  seedRegistryDefaultValues,
  withItemsInDefaultOutfit,
  DiagnosticCollector,
  type CharacterProfile,
  type Diagnostic,
} from "@/contracts";
import { characters, db } from "@/server/db";
import {
  materializeSuggestedItems,
  prepareSuggestedItemEmbeddings,
  queueEmbedRefresh,
  type MaterializedSuggestion,
} from "./library";
import { characterCreateSchema, type CharacterCreateBody } from "./schemas";
import { prefillFemaleHumanAttributes } from "./character-creation-prefill";

export interface CharacterCreationResponse {
  character: typeof characters.$inferSelect;
  diagnostics: Diagnostic[];
  materializedSuggestions: MaterializedSuggestion[];
}

export type CharacterCreationOutcome =
  | { status: "created"; response: CharacterCreationResponse; httpStatus: 201 }
  | { status: "create_failed" };

function profileForCreate(
  profile: CharacterProfile,
  suggestedIds: readonly string[],
  prefillBlankProfile: boolean,
): CharacterProfile {
  // A truly blank profile (the library's New button) is born with the curated
  // registry defaults + the body-config those imply (gender=female seeds
  // vulva/breasts). Authored forge/API attributes pass through untouched.
  const blank = profile.attributes.length === 0;
  const seeded = blank ? seedRegistryDefaultValues(profile.attributes) : profile.attributes;
  const seededConfig = blank ? seedBodyConfigFromAttributes(seeded) : null;
  const body = {
    speciesId: profile.speciesId,
    heritageId: profile.heritageId,
    bodyPlanId: profile.bodyPlanId,
    intimateRegions: seededConfig?.intimateRegions ?? profile.intimateRegions,
    bodyFeatures: seededConfig?.bodyFeatures ?? profile.bodyFeatures,
  };
  const baseline = materializeBodyDefaults(seeded, body);
  // Manual New is the only caller requesting the preset. An authored profile
  // still bypasses it even if the caller asks for it and has no attributes.
  const attributes = prefillBlankProfile && isDeepStrictEqual(profile, emptyCharacterProfile())
    ? prefillFemaleHumanAttributes(baseline, body)
    : baseline;
  return withItemsInDefaultOutfit(
    {
      ...profile,
      attributes,
      ...(seededConfig
        ? { intimateRegions: seededConfig.intimateRegions, bodyFeatures: seededConfig.bodyFeatures }
        : {}),
    },
    suggestedIds,
  );
}

/**
 * The profile and tags for an untouched creation reservation, with or
 * without the manual preset. The first Forge recognizes both exact variants
 * without treating an edited character as blank.
 */
export function blankCreatedCharacterContent(prefillBlankProfile = false): { profile: CharacterProfile; tags: string[] } {
  const body = characterCreateSchema.parse({ name: "blank" });
  return { profile: profileForCreate(body.profile, [], prefillBlankProfile), tags: body.tags };
}

/** Create one character and its suggested library items atomically. */
export async function createOwnedCharacter(
  ownerId: string,
  body: CharacterCreateBody,
  { prefillBlankProfile = false }: { prefillBlankProfile?: boolean } = {},
): Promise<CharacterCreationOutcome> {
  // One batched provider call, completed before the character transaction.
  const preparedEmbeddings = await prepareSuggestedItemEmbeddings(body.suggestedItems);
  const newItemIds: string[] = [];

  const outcome = await db().transaction(async (tx): Promise<CharacterCreationOutcome> => {
    const sink = new DiagnosticCollector();
    const materialized = await materializeSuggestedItems(ownerId, body.suggestedItems, sink, {
      executor: tx,
      preparedEmbeddings,
      onCreated: (id) => newItemIds.push(id),
    });
    const [row] = await tx
      .insert(characters)
      .values({
        ownerId,
        name: body.name,
        profile: profileForCreate(
          body.profile,
          materialized.ids,
          prefillBlankProfile && body.tags.length === 0 && body.suggestedItems.length === 0,
        ),
        tags: body.tags,
      })
      .returning();
    if (!row) return { status: "create_failed" };
    return {
      status: "created",
      response: { character: row, diagnostics: sink.items, materializedSuggestions: materialized.materializedSuggestions },
      httpStatus: 201,
    };
  });

  if (outcome.status === "created") {
    for (const id of newItemIds) queueEmbedRefresh("item", id);
    queueEmbedRefresh("character", outcome.response.character.id);
  }
  return outcome;
}
