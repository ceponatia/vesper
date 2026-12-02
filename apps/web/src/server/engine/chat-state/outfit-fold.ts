import type { ChatState } from "./types";
import {
  type CharacterProfile,
  type DiagnosticSink,
  applyWornGarmentChanges,
  diag,
  type PersonaProfile,
  type ChatPlayerState,
} from "@/contracts";
import {
  loadChatWardrobe,
  wardrobeDescriptors,
  playerWornIds,
} from "../chat-wardrobe";
import {
  type OutfitEvidenceExchange,
  type OutfitEvidenceOwner,
  matchOutfitPresetInText,
  outfitChangeEvidenceValidated,
} from "./outfit-evidence";

/** The archivist's outfit proposal shape — structural, so the fold never imports the schema type. */
export interface OutfitProposal {
  description: string;
  /** The verbatim clause from this exchange stating the outfit changed ("" ⇒ no claim). */
  changeEvidence: string;
  exposed: boolean;
  removed: readonly string[];
  added: readonly string[];
}

/** The player's outfit proposal — the same, minus `exposed` (always computed). */
export interface PlayerOutfitProposal {
  description: string;
  changeEvidence: string;
  removed: readonly string[];
  added: readonly string[];
}

/** Resolve a named preset only when the exchange evidences the owner's change. */
function evidencedPreset(
  profile: Pick<CharacterProfile, "outfits">,
  proposal: PlayerOutfitProposal,
  exchange: OutfitEvidenceExchange,
  owner: OutfitEvidenceOwner,
) {
  return outfitChangeEvidenceValidated(proposal.changeEvidence, exchange, owner)
    ? matchOutfitPresetInText(profile, proposal.description)
    : undefined;
}

async function resolveStructuredChange(args: {
  profile: Pick<CharacterProfile, "outfits">;
  ownerId: string;
  wornIds: readonly string[];
  proposal: PlayerOutfitProposal;
  exchange: OutfitEvidenceExchange;
  evidenceOwner: OutfitEvidenceOwner;
  scenePlaceName?: string;
  sink?: DiagnosticSink;
}): Promise<{ wornItemIds: string[]; outfitPresetId?: string } | undefined> {
  const { proposal } = args;
  const preset = evidencedPreset(args.profile, proposal, args.exchange, args.evidenceOwner);
  if (preset) {
    const items = await loadChatWardrobe(args.ownerId, preset.items, args.sink);
    const available = new Set(items.map((item) => item.id));
    if (preset.items.every((id) => available.has(id))) {
      return { wornItemIds: [...preset.items], outfitPresetId: preset.id };
    }
    return undefined;
  }
  const canDoff = Boolean(args.scenePlaceName?.trim());
  if (!canDoff && proposal.removed.length > 0) {
    args.sink?.push(diag("info", "garment_op.place_unresolved", "the scene has no named place — garment stays worn"));
  }
  const removed = canDoff ? proposal.removed : [];
  if (removed.length === 0 && proposal.added.length === 0) return undefined;
  const worn = await loadChatWardrobe(args.ownerId, args.wornIds, args.sink);
  const poolIds = [...new Set(args.profile.outfits.flatMap((p) => p.items))].filter(
    (id) => !args.wornIds.includes(id),
  );
  const pool = poolIds.length ? await loadChatWardrobe(args.ownerId, poolIds, args.sink) : [];
  const { wornIds } = applyWornGarmentChanges({
    wornIds: args.wornIds,
    worn: wardrobeDescriptors(worn),
    pool: wardrobeDescriptors(pool),
    change: { removed, added: proposal.added },
    overlay: "",
    sink: args.sink,
  });
  if (wornIds.length === args.wornIds.length && wornIds.every((id, index) => id === args.wornIds[index])) return undefined;
  return { wornItemIds: wornIds };
}

/** Fold only changes that resolve to wardrobe records. Unmatched prose is not state. */
export async function foldOutfitProposal(args: {
  profile: CharacterProfile;
  ownerId: string;
  state: ChatState;
  proposal: OutfitProposal | undefined;
  exchange: OutfitEvidenceExchange;
  evidenceOwner: OutfitEvidenceOwner;
  scenePlaceName?: string;
  sink?: DiagnosticSink;
}): Promise<Partial<ChatState>> {
  if (!args.proposal) return {};
  const patch = await resolveStructuredChange({
    ...args, proposal: args.proposal, wornIds: args.state.wornItemIds,
  });
  return patch ? { ...patch, wardrobeKnown: true } : {};
}

/** Player equipment uses the same records and matching, with the persona's starting preset. */
export async function foldPlayerOutfitProposal(args: {
  persona: PersonaProfile | undefined;
  ownerId: string;
  playerState: ChatPlayerState;
  proposal: PlayerOutfitProposal | undefined;
  exchange: OutfitEvidenceExchange;
  evidenceOwner: OutfitEvidenceOwner;
  scenePlaceName?: string;
  sink?: DiagnosticSink;
}): Promise<Partial<ChatPlayerState>> {
  if (!args.proposal || !args.persona) return {};
  const patch = await resolveStructuredChange({
    ...args, proposal: args.proposal, profile: args.persona, wornIds: playerWornIds(args.playerState, args.persona),
  });
  return patch ? { ...patch, seeded: true, wardrobeKnown: true } : {};
}
